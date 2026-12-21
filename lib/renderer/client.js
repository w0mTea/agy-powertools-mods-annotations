// Injected renderer runtime for agy-powertools-mods-annotations.
// Strictly renders ALL private UI (toolbar, popovers, edge pills, summary popover, drawer, pulse rects)
// inside an isolated external Portal outside React #root (with Shadow Root + translate="no").
// Strictly uses safe DOM APIs (createElement / textContent) with zero raw HTML string injection.
(function (globalScope) {
  function createEl(doc, tag, props = {}, ...children) {
    const node = doc.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'className') node.className = v;
      else if (k === 'text') node.textContent = String(v);
      else if (k === 'style' && typeof v === 'object') {
        for (const [sk, sv] of Object.entries(v)) node.style[sk] = sv;
      } else if (k.startsWith('on') && typeof v === 'function') {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (v === true) {
        node.setAttribute(k, '');
      } else {
        node.setAttribute(k, String(v));
      }
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      node.appendChild(typeof c === 'string' || typeof c === 'number' ? doc.createTextNode(String(c)) : c);
    }
    return node;
  }

  function clearNode(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
  }

  function parseHotkeySpec(spec) {
    if (!spec || typeof spec !== 'string') return null;
    const parts = spec.split('+').map(p => p.trim()).filter(Boolean);
    if (parts.length < 2) return null;
    const key = parts[parts.length - 1].toUpperCase();
    const mods = new Set(parts.slice(0, -1).map(m => m.toLowerCase()));
    let expectedCode = '';
    if (/^[A-Z]$/.test(key)) expectedCode = `Key${key}`;
    else if (/^[0-9]$/.test(key)) expectedCode = `Digit${key}`;
    else if (/^F([1-9]|1[0-2])$/.test(key)) expectedCode = key;
    else return null;
    return {
      ctrl: mods.has('ctrl'),
      alt: mods.has('alt'),
      shift: mods.has('shift'),
      meta: mods.has('meta'),
      code: expectedCode
    };
  }

  function matchesHotkeyEvent(e, spec) {
    const parsed = parseHotkeySpec(spec);
    if (!parsed) return false;
    if (e.isComposing || e.repeat || e.defaultPrevented) return false;
    return (
      e.code === parsed.code &&
      Boolean(e.ctrlKey) === parsed.ctrl &&
      Boolean(e.altKey) === parsed.alt &&
      Boolean(e.shiftKey) === parsed.shift &&
      Boolean(e.metaKey) === parsed.meta
    );
  }

  function isEditableTarget(target) {
    if (!target || target.nodeType !== 1) return false;
    const tag = String(target.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (target.isContentEditable) return true;
    return Boolean(target.closest?.('[contenteditable="true"], input, textarea'));
  }

  function getCurrentConversationId() {
    const m = String(globalScope.location?.pathname || '').match(/^\/c\/([^/?#]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  }

  const conversationRow = '[data-testid^="conversation-row-"]';

  function rowTitle(row, link = row?.querySelector('a[href^="/c/"]')) {
    // The native link can be an empty overlay. Its accessible label and
    // sibling title span exclude timestamps, project names and row actions.
    if (row?.querySelector('[data-testid="inline-edit-input"]')) return '';
    return (row?.querySelector('span.truncate.inline-block')?.textContent?.trim() ||
      link?.getAttribute('aria-label')?.trim() || link?.textContent?.trim() || '').slice(0, MAX_TITLE_LENGTH);
  }

  function getConversationTitle(doc, convId) {
    if (!convId) return '';
    const id = CSS.escape(convId);
    const row = doc.querySelector(`${conversationRow}[data-cascade-id="${id}"]`);
    if (row) return rowTitle(row);
    const link = doc.querySelector(`a[href="/c/${id}"], a[href^="/c/${id}?"]`);
    const linkText = rowTitle(null, link);
    if (linkText) return linkText;
    const title = String(doc.title || '').replace(/\s*[-|—]\s*Antigravity.*$/i, '').trim();
    return /^Antigravity$/i.test(title) ? '' : title.slice(0, MAX_TITLE_LENGTH);
  }

  function findScrollContainer(el) {
    const viewport = el?.closest('[data-testid="autoscroll-viewport"]');
    if (viewport) return viewport;
    let cur = el?.parentElement;
    while (cur && cur !== el.ownerDocument?.documentElement) {
      const style = globalScope.getComputedStyle?.(cur);
      if (style && /(auto|scroll|overlay)/.test(style.overflowY || '') && cur.scrollHeight > cur.clientHeight + 4) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return el?.ownerDocument?.scrollingElement || el?.ownerDocument?.documentElement;
  }

  const excludedConversationRoots = '[data-agy-powertools-root], [data-agy-ext-root], [data-testid="subagent-tab-conversation"], [data-testid="side-question-tab-conversation"]';

  function conversationPage(doc, convId) {
    const view = [...doc.querySelectorAll('[data-testid="conversation-view"]')].find(el => {
      const id = el.getAttribute('data-cascade-id');
      return (!id || id === convId) && !el.closest(excludedConversationRoots);
    });
    // The host keeps the older-messages button mounted (and often visually hidden)
    // even at the beginning of the conversation. Its disabled state is authoritative.
    const control = name => [...(view?.querySelectorAll(`[data-testid="${name}"]`) || [])]
      .find(el => !el.closest(excludedConversationRoots));
    const button = control('load-older-messages-button');
    const older = button?.disabled || button?.getAttribute('aria-disabled') === 'true' ? null : button;
    const newer = control('detached-window-spacer');
    const busy = button?.getAttribute('aria-busy') === 'true' || Boolean(control('load-newer-status') || control('hidden-slice-loading'));
    return { view, older, newer, busy };
  }

  function isDarkTheme(doc) {
    if (doc.documentElement.classList.contains('dark')) return true;
    if (doc.body?.getAttribute('data-agy-theme') === 'dark') return true;
    return Boolean(globalScope.matchMedia?.('(prefers-color-scheme: dark)')?.matches);
  }

  function mountAnnotationsClient(BOOT) {
    const doc = globalScope.document;
    const pendingRpc = new Map();
    const savedTitles = new Map();
    const observedTitles = new WeakMap();
    const anchorStates = new Map(); // annotationId -> AnchorRuntimeState
    const anchoredRanges = new Map(); // annotationId -> { range, runtime, item, startOffset, endOffset }
    const rangeToId = new WeakMap();
    const messageElMap = new WeakMap();
    const mutationTimes = new WeakMap();

    let disposed = false;
    let activeSnapshot = {
      storageMode: 'read-write',
      revision: 0,
      resolvedLanguage: 'zh-CN',
      cdpStatus: { state: 'READY' },
      windows: [],
      defaultWindowId: BOOT.windowId,
      conversations: [],
      settings: typeof createDefaultSettings === 'function' ? createDefaultSettings() : null,
      items: []
    };

    let currentRuntimes = [];
    let drawerOpen = false;
    let drawerPanel = null;
    let activePopover = null; // { kind: 'edit' | 'conflict' | 'summary' | 'bookmark', ... }
    let currentSelectionDraft = null;
    let rafRepaint = 0;
    let lastConversationId = '';
    let contextHeartbeat = null;
    let activeJumpOp = null;
    const mountedToolbarBtns = new Map(); // actionRow -> { btn, rt, msgItems, sig }
    let overviewRowState = null; // { btn, parent, sig }

    function t() {
      const lang = activeSnapshot.resolvedLanguage || 'zh-CN';
      return (BOOT.messagesByLang && (BOOT.messagesByLang[lang] || BOOT.messagesByLang.en)) || {};
    }

    // 1. Inject light-DOM ::highlight() stylesheet ONLY (zero private content in light DOM)
    const highlightStyleEl = doc.createElement('style');
    highlightStyleEl.setAttribute('data-ptmod-annotations-style', 'true');
    highlightStyleEl.textContent = BOOT.stylesCss;
    (doc.head || doc.documentElement).appendChild(highlightStyleEl);

    // 2. Mount isolated external Portal outside React #root with Shadow Root (P0-01)
    const portalHost = doc.createElement('div');
    portalHost.setAttribute('data-ptmod-annotations-root', 'true');
    portalHost.setAttribute('data-ptmod-annotations-ignore', 'true');
    portalHost.setAttribute('translate', 'no');
    portalHost.setAttribute('data-theme', isDarkTheme(doc) ? 'dark' : 'light');
    doc.documentElement.appendChild(portalHost);

    const shadow = portalHost.attachShadow({ mode: 'open' });
    const shadowStyle = doc.createElement('style');
    shadowStyle.textContent = BOOT.stylesCss;
    shadow.appendChild(shadowStyle);

    const layer = createEl(doc, 'div', { className: 'ptmod-annotations-portal-layer', translate: 'no' });
    shadow.appendChild(layer);

    const pulseLayer = createEl(doc, 'div');
    const toolbarSlot = createEl(doc, 'div');
    const popoverSlot = createEl(doc, 'div');
    const drawerSlot = createEl(doc, 'div');
    const tooltipSlot = createEl(doc, 'div');
    const toastSlot = createEl(doc, 'div', { className: 'ptmod-annotations-toast-host', style: { position: 'fixed', right: '18px', bottom: '18px', left: 'auto', width: 'min(340px, calc(100vw - 36px))' } });

    layer.append(pulseLayer, toolbarSlot, popoverSlot, drawerSlot, tooltipSlot, toastSlot);

    let tooltipTimer = null;
    function hideHoverTooltip() {
      if (tooltipTimer) {
        clearTimeout(tooltipTimer);
        tooltipTimer = null;
      }
      clearNode(tooltipSlot);
    }

    function showHoverTooltip(anchorEl, text) {
      hideHoverTooltip();
      if (!anchorEl || !anchorEl.isConnected || !text) return;
      tooltipTimer = setTimeout(() => {
        tooltipTimer = null;
        if (disposed || !anchorEl.isConnected) return;
        const rect = anchorEl.getBoundingClientRect();
        if (!rect.width && !rect.height) return;
        const vw = globalScope.innerWidth || 1200;
        const centerX = Math.max(48, Math.min(vw - 48, rect.left + rect.width / 2));
        const showBelow = rect.top < 44;
        const tip = createEl(doc, 'div', {
          className: `ptmod-annotations-tooltip${showBelow ? ' is-below' : ''}`,
          role: 'tooltip',
          text,
          style: showBelow
            ? { left: `${centerX}px`, top: `${rect.bottom + 6}px` }
            : { left: `${centerX}px`, top: `${rect.top - 6}px` }
        });
        clearNode(tooltipSlot);
        tooltipSlot.appendChild(tip);
      }, 120);
    }

    const composerAdapter = globalScope.__ptmodCreateComposerAdapter?.({
      doc,
      getCurrentConversationId
    });

    // RPC transport to Sidecar Host via validated CDP binding
    function sendRpc(method, params = {}, extra = {}) {
      return new Promise((resolve, reject) => {
        const binding = globalScope[BOOT.bindingName];
        if (typeof binding !== 'function') {
          reject(new Error('CDP host binding unavailable'));
          return;
        }
        const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
        const timer = setTimeout(() => {
          pendingRpc.delete(requestId);
          reject(new Error(`RPC ${method} timed out`));
        }, 8000);
        pendingRpc.set(requestId, { resolve, reject, timer });
        binding(
          JSON.stringify({
            protocolVersion: 1,
            requestId,
            method,
            params,
            ...extra
          })
        );
      });
    }

    let toastTimer = null;
    function showToast(text, { undoId = '', durationMs = 3500 } = {}) {
      if (toastTimer) clearTimeout(toastTimer);
      clearNode(toastSlot);
      if (!text) return;
      const msg = t();
      toastSlot.appendChild(
        createEl(
          doc,
          'div',
          { className: 'ptmod-annotations-toast', role: 'status' },
          createEl(doc, 'span', { text }),
          undoId
            ? createEl(doc, 'button', {
                type: 'button',
                className: 'ptmod-annotations-btn ptmod-annotations-btn--primary',
                text: msg.actions?.undo || 'Undo',
                onClick: async () => {
                  clearNode(toastSlot);
                  const res = await sendRpc('restoreAnnotation', { id: undoId }).catch(() => null);
                  if (res?.ok) {
                    const conflicts = res.result?.conflictIds || [];
                    showToast(conflicts.length ? msg.toasts?.restoreConflict : msg.toasts?.restored);
                    await refreshSnapshot();
                  }
                }
              })
            : null
        )
      );
      toastTimer = setTimeout(() => clearNode(toastSlot), durationMs);
    }

    function syncThemeAttr() {
      const dark = isDarkTheme(doc);
      portalHost.setAttribute('data-theme', dark ? 'dark' : 'light');
      const high = activeSnapshot.settings?.highlightIntensity === 'high' || activeSnapshot.settings?.highContrast;
      if (high) doc.documentElement.setAttribute('data-ptmod-annotations-contrast', 'high');
      else doc.documentElement.removeAttribute('data-ptmod-annotations-contrast');
    }

    function isMessageStreaming(el) {
      if (!el || !el.isConnected) return false;
      if (el.getAttribute('data-streaming') === 'true' || el.closest?.('[data-streaming="true"]')) return true;
      if (el.querySelector?.('[data-streaming="true"]')) return true;
      const lastMut = mutationTimes.get(el) || 0;
      if (lastMut && Date.now() - lastMut < 1200) return true;
      return false;
    }

    function collectMessageRuntimes(view, convId) {
      if (!convId || !view) return [];

      const runtimes = [];
      let nextConversationIndex = 0;
      let agentIdx = 0;
      let userIdx = 0;
      let thinkingIdx = 0;

      const blocks = view.querySelectorAll('[data-testid="agent-response"], [data-testid="user-input-step"]');
      for (const block of blocks) {
        if (block.closest(excludedConversationRoots)) {
          continue;
        }
        const testId = block.getAttribute('data-testid');
        // Keep the role-specific messageIndex for anchoring. Sorting needs a shared index.
        const conversationIndex = nextConversationIndex++;

        if (testId === 'user-input-step') {
          const contentEl = block.querySelector('[data-testid="user-message-bubble"]') || block;
          const projection = buildTextProjection(contentEl);
          const idx = userIdx++;
          const rt = {
            scopeId: 'local',
            conversationId: convId,
            role: 'user',
            conversationIndex,
            messageIndex: idx,
            messageKey: `user:${projection.fingerprint}`,
            messageFingerprint: projection.fingerprint,
            projectionVersion: projection.version,
            projection,
            containerEl: block,
            contentEl,
            streaming: isMessageStreaming(block)
          };
          messageElMap.set(contentEl, rt);
          runtimes.push(rt);
          continue;
        }

        if (testId === 'agent-response') {
          const idx = agentIdx++;
          // Mutually exclusive: thinking blocks vs main agent markdown body (P1-08)
          const thinkingTriggers = block.querySelectorAll('[data-testid="thinking-collapsible-trigger"]');
          const thinkingRoots = new Set();
          let blockSubIdx = 0;

          for (const trigger of thinkingTriggers) {
            const panelCandidate = trigger.nextElementSibling;
            if (!panelCandidate) continue;
            const mdRoot = panelCandidate.matches?.('[data-markdown-root]')
              ? panelCandidate
              : panelCandidate.querySelector?.('[data-markdown-root]');
            if (!mdRoot) continue;
            thinkingRoots.add(mdRoot);
            thinkingRoots.add(panelCandidate);

            const hiddenByTranslation = Boolean(
              mdRoot.hasAttribute('data-agy-translate-hidden') ||
              mdRoot.closest?.('[data-agy-translate-hidden]')
            );
            const projection = buildTextProjection(mdRoot);
            const tIdx = thinkingIdx++;
            const rt = {
              scopeId: 'local',
              conversationId: convId,
              role: 'thinking',
              conversationIndex,
              blockIndex: blockSubIdx++,
              messageIndex: tIdx,
              messageKey: `thinking:${projection.fingerprint}`,
              messageFingerprint: projection.fingerprint,
              projectionVersion: projection.version,
              projection,
              containerEl: panelCandidate,
              contentEl: mdRoot,
              triggerEl: trigger,
              hiddenByTranslation,
              streaming: isMessageStreaming(block)
            };
            messageElMap.set(mdRoot, rt);
            runtimes.push(rt);
          }

          const bodyRoot =
            block.querySelector('[data-testid="planner-response-text"]') ||
            [...block.querySelectorAll('[data-markdown-root]')].find(el => !thinkingRoots.has(el) && !el.closest('[data-testid="tool-group-collapsible"]')) ||
            null;

          if (bodyRoot) {
            const projection = buildTextProjection(bodyRoot, {
              extraExclude: node => thinkingRoots.has(node)
            });
            const rt = {
              scopeId: 'local',
              conversationId: convId,
              role: 'agent',
              conversationIndex,
              messageIndex: idx,
              messageKey: `agent:${projection.fingerprint}`,
              messageFingerprint: projection.fingerprint,
              projectionVersion: projection.version,
              projection,
              containerEl: block,
              contentEl: bodyRoot,
              streaming: isMessageStreaming(block)
            };
            messageElMap.set(bodyRoot, rt);
            runtimes.push(rt);
          }
        }
      }
      return runtimes;
    }

    function messageLocator(runtime) {
      return {
        scopeId: runtime.scopeId,
        conversationId: runtime.conversationId,
        role: runtime.role,
        messageKey: runtime.messageKey,
        messageIndex: runtime.messageIndex,
        conversationIndex: runtime.conversationIndex,
        blockIndex: runtime.blockIndex,
        messageFingerprint: runtime.messageFingerprint,
        projectionVersion: runtime.projectionVersion
      };
    }

    function clearOwnCssHighlights() {
      if (!globalScope.CSS?.highlights) return;
      // Strictly delete ONLY our own named highlights — NEVER call CSS.highlights.clear() (P1-04)
      for (const name of HIGHLIGHT_NAMES) {
        globalScope.CSS.highlights.delete(name);
      }
    }

    function repaintHighlightsAndPills() {
      if (disposed) return;
      if (rafRepaint) {
        globalScope.cancelAnimationFrame(rafRepaint);
        rafRepaint = 0;
      }
      syncThemeAttr();
      const convId = getCurrentConversationId();
      if (convId !== lastConversationId) reportContext({ repainting: true });
      const { view, older, newer, busy } = conversationPage(doc, convId);
      currentRuntimes = collectMessageRuntimes(view, convId);
      anchoredRanges.clear();
      anchorStates.clear();

      const convItems = (activeSnapshot.items || []).filter(i => i.conversationId === convId);
      const isLoading = Boolean(older || newer || busy || !currentRuntimes.length);
      const hasCollapsedThinking = Boolean(view?.querySelector('[data-testid="thinking-collapsible-trigger"][aria-expanded="false"]'));

      const groups = new Map();
      for (const c of BOOT.colorIds) {
        groups.set(`${CSS_PREFIX}-${c}`, []);
        groups.set(`${CSS_PREFIX}-${c}-noted`, []);
      }

      for (const item of convItems) {
        if (item.kind === 'bookmark') {
          const res = resolveBookmarkAnchor(item, currentRuntimes, { isLoading });
          anchorStates.set(item.id, res.state);
          if (res.state === 'anchored' && res.messageRuntime) {
            anchoredRanges.set(item.id, { range: null, runtime: res.messageRuntime, item });
          }
          continue;
        }

        const res = resolveHighlightAnchor(item, currentRuntimes, { hasCollapsedThinking, isLoading });
        anchorStates.set(item.id, res.state);
        if (res.state === 'anchored' && res.messageRuntime) {
          const range = offsetsToDomRange(doc, res.messageRuntime.projection, res.startOffset, res.endOffset);
          if (range) {
            rangeToId.set(range, item.id);
            anchoredRanges.set(item.id, {
              range,
              runtime: res.messageRuntime,
              item,
              startOffset: res.startOffset,
              endOffset: res.endOffset
            });
            const hasNote = Boolean(item.note && item.note.trim());
            const groupName = `${CSS_PREFIX}-${item.color}${hasNote ? '-noted' : ''}`;
            groups.get(groupName)?.push(range);
          }
        }
      }

      clearOwnCssHighlights();
      if (globalScope.CSS?.highlights && typeof globalScope.Highlight === 'function') {
        for (const [name, ranges] of groups.entries()) {
          if (!ranges.length) continue;
          const hl = new globalScope.Highlight(...ranges);
          hl.priority = name.endsWith('-noted') ? 2 : 1;
          globalScope.CSS.highlights.set(name, hl);
        }
      }

      // Live positions also cover annotations saved before conversationIndex existed.
      const positions = {};
      for (const [id, { runtime, startOffset }] of anchoredRanges) {
        positions[id] = [runtime.conversationIndex, runtime.blockIndex ?? 0, startOffset ?? -1];
      }
      activeSnapshot.positions = positions;
      syncOverviewPanelEntry(convItems.length);
      syncMessageToolbarButtons();
      updateDrawer(convId);
    }

    function scheduleRepaint() {
      if (rafRepaint || disposed) return;
      rafRepaint = globalScope.requestAnimationFrame(() => {
        rafRepaint = 0;
        repaintHighlightsAndPills();
      });
    }

    function createChevronSvg() {
      const ns = 'http://www.w3.org/2000/svg';
      const svg = doc.createElementNS(ns, 'svg');
      svg.setAttribute('width', '14');
      svg.setAttribute('height', '14');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.8');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('class', 'ptmod-annotations-overview-chevron');
      const path = doc.createElementNS(ns, 'path');
      path.setAttribute('d', 'M9 18l6-6-6-6');
      svg.appendChild(path);
      return svg;
    }

    function clearOverviewPanelEntry() {
      if (overviewRowState?.btn) {
        try { overviewRowState.btn.remove(); } catch {}
      }
      overviewRowState = null;
    }

    // Mounts a native-styled "批注 / Notes" entry directly inside Antigravity's right-side Overview Panel
    // right under the Plugins row, eliminating any floating overlap with the overview pin button.
    function syncOverviewPanelEntry(count) {
      if (!getCurrentConversationId()) {
        clearOverviewPanelEntry();
        return;
      }
      const panels = [...doc.querySelectorAll('[data-testid="overview-panel"]')].filter(p => p.isConnected);
      const panel =
        panels.find(p => {
          const r = p.getBoundingClientRect?.();
          return r && r.width > 0 && r.height > 0;
        }) || panels[0] || null;
      if (!panel) {
        clearOverviewPanelEntry();
        return;
      }

      const nativeRows = [...panel.querySelectorAll('[data-testid^="overview-panel-row-"]')].filter(
        el => !el.closest('[data-agy-powertools-root],[data-agy-ext-root]')
      );
      let parent = null;
      let insertBefore = null;
      let anchorLastRow = null;
      if (nativeRows.length > 0) {
        anchorLastRow = nativeRows[nativeRows.length - 1];
        parent = anchorLastRow.parentElement;
        insertBefore = anchorLastRow.nextSibling;
      } else {
        parent = panel;
        insertBefore = null;
      }
      if (!parent) return;

      const msg = t();
      const label = msg.drawerButton || 'Notes';
      const sig = `${label}|${count}|${drawerOpen ? 1 : 0}`;

      const misplaced = Boolean(
        overviewRowState &&
        anchorLastRow &&
        overviewRowState.btn.parentElement === parent &&
        anchorLastRow.nextSibling !== overviewRowState.btn
      );

      if (!overviewRowState || !overviewRowState.btn.isConnected || overviewRowState.btn.parentElement !== parent || misplaced) {
        clearOverviewPanelEntry();
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.setAttribute('data-ptmod-annotations-overview-row', 'true');
        btn.setAttribute('data-ptmod-annotations-ignore', 'true');
        btn.setAttribute('translate', 'no');
        btn.addEventListener('click', e => {
          e.stopPropagation();
          toggleDrawer();
        });
        if (insertBefore && insertBefore.parentElement === parent) {
          parent.insertBefore(btn, insertBefore);
        } else {
          parent.appendChild(btn);
        }
        overviewRowState = { btn, parent, sig: '' };
      }

      if (overviewRowState.sig !== sig) {
        overviewRowState.sig = sig;
        const btn = overviewRowState.btn;
        btn.className = `ptmod-annotations-overview-row${drawerOpen ? ' is-active' : ''}`;
        btn.setAttribute('aria-label', count > 0 ? `${label} (${count})` : label);
        btn.setAttribute('aria-expanded', String(drawerOpen));
        clearNode(btn);
        const icon = createBookmarkSvg(count > 0);
        icon.setAttribute('width', '15');
        icon.setAttribute('height', '15');
        icon.setAttribute('class', 'ptmod-annotations-overview-icon');
        btn.appendChild(icon);
        btn.appendChild(createEl(doc, 'span', { className: 'ptmod-annotations-overview-label', text: label }));
        if (count > 0) {
          btn.appendChild(createEl(doc, 'span', { className: 'ptmod-annotations-overview-count', text: String(count) }));
        }
        btn.appendChild(createChevronSvg());
      }
    }

    function createBookmarkSvg(filled) {
      const ns = 'http://www.w3.org/2000/svg';
      const svg = doc.createElementNS(ns, 'svg');
      svg.setAttribute('width', '14');
      svg.setAttribute('height', '14');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', filled ? 'currentColor' : 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.8');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('aria-hidden', 'true');
      const path = doc.createElementNS(ns, 'path');
      path.setAttribute('d', 'M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z');
      svg.appendChild(path);
      return svg;
    }

    function findMessageActionRow(rt) {
      if (!rt?.containerEl?.isConnected) return null;

      if (rt.role === 'user') {
        const actions = rt.containerEl.querySelector('[data-testid="user-message-actions"]');
        return actions ? { row: actions, insertBefore: null } : null;
      }

      if (rt.role !== 'agent') return null;

      const response = rt.containerEl;
      const EXCLUDED = '[data-agy-powertools-root],[data-agy-ext-root],[data-ptmod-annotations-toolbar-btn],[data-markdown-root],[data-testid="user-input-step"],[data-testid="planner-response-text"],[data-testid="tool-group-collapsible"],[data-testid="worked-for-collapsible"]';
      const BOUNDARY = '[data-testid="agent-response"],[data-testid="user-input-step"],[data-testid="conversation-view"],.surface-composer-card';

      const allowed = el => {
        if (!el || el.closest?.(EXCLUDED)) return false;
        const owner = el.closest?.('[data-testid="agent-response"]');
        return !owner || owner === response;
      };

      const rankButton = b => {
        const vals = [
          b.getAttribute?.('aria-label'),
          b.getAttribute?.('data-agy-original-aria-label'),
          b.getAttribute?.('title'),
          b.getAttribute?.('data-agy-original-title'),
          b.getAttribute?.('data-tooltip-content')
        ];
        for (const raw of vals) {
          const s = String(raw || '').trim();
          if (!s) continue;
          if (/^(?:Bad response|Good response|无帮助|有帮助|無幫助|有幫助)$/i.test(s)) return 2;
          if (/^(?:Copy|复制|複製)$/i.test(s)) return 1;
        }
        const iconText = String(b.textContent || '').trim();
        if (/^(?:thumb_down|thumb_up)$/i.test(iconText)) return 2;
        if (/^content_copy$/i.test(iconText)) return 1;
        return 0;
      };

      const unwrapRow = btn => {
        const countBtns = el =>
          [...(el?.querySelectorAll?.('button,[role="button"]') || [])].filter(
            b => !b.closest?.('[data-agy-powertools-root],[data-agy-ext-root],[data-ptmod-annotations-toolbar-btn]')
          ).length;
        let cur = btn.parentElement || null;
        for (let i = 0; i < 3 && cur?.parentElement && countBtns(cur) === 1; i++) {
          const outer = cur.parentElement;
          if (outer === doc.body || outer === doc.documentElement || outer.matches?.(BOUNDARY) || outer.querySelector?.(BOUNDARY)) {
            break;
          }
          const n = countBtns(outer);
          if (n >= 2) return outer;
          if (n === 1) cur = outer;
          else break;
        }
        return btn.parentElement || null;
      };

      const isTurnBox = el => Boolean(
        el && el !== doc.body && el !== doc.documentElement &&
        !el.matches?.('[data-testid="conversation-view"],.surface-composer-card') &&
        !el.querySelector?.('[data-testid="agent-input-box"],.surface-composer-card,[data-testid="model-selector-trigger"]')
      );

      const containers = [];
      const turnScope = response.closest?.('[data-turn-content]');
      if (isTurnBox(turnScope) && turnScope.querySelectorAll('[data-testid="agent-response"]').length <= 1) {
        containers.push(turnScope);
      }
      for (let el = response.parentElement; isTurnBox(el) && el.querySelectorAll('[data-testid="agent-response"]').length === 1; el = el.parentElement) {
        if (!containers.includes(el)) containers.push(el);
      }
      if (!containers.length) containers.push(response);

      let anchorBtn = null;
      let copyBtn = null;
      for (const box of containers) {
        for (const sel of ['[aria-label="Bad response"]', '[data-agy-original-aria-label="Bad response"]', '[aria-label="Good response"]', '[data-agy-original-aria-label="Good response"]']) {
          const hit = box.querySelector?.(sel);
          if (allowed(hit)) { anchorBtn = hit; break; }
        }
        if (anchorBtn) break;
        const btns = [...(box.querySelectorAll?.('button,[role="button"]') || [])].filter(allowed);
        for (const b of btns) {
          const r = rankButton(b);
          if (r === 2) { anchorBtn = b; break; }
          if (r === 1 && !copyBtn) copyBtn = b;
        }
        if (anchorBtn) break;
      }

      const targetBtn = anchorBtn || copyBtn;
      if (!targetBtn) return null;
      const row = unwrapRow(targetBtn);
      if (!row) return null;

      // Insert right before Powertools's "..." (agy-response-actions) or turn-meta block,
      // landing right next to the thumbs-down button where the user expects it.
      let insertBefore = null;
      for (const child of row.children) {
        if (child.matches?.('[data-ptmod-annotations-toolbar-btn]')) continue;
        if (
          child.matches?.('[data-agy-powertools-root],[data-testid="agy-response-actions"]') ||
          child.querySelector?.('[data-testid="agy-response-actions"],[data-agy-powertools-root]')
        ) {
          insertBefore = child;
          break;
        }
      }
      return { row, insertBefore };
    }

    function clearMountedToolbarButtons() {
      for (const entry of mountedToolbarBtns.values()) {
        try { entry.btn.remove(); } catch {}
      }
      mountedToolbarBtns.clear();
    }

    // Mounts a pure SVG icon-only button (textContent === "") into each message's native bottom action bar.
    // Zero private text ever enters the native message DOM (P0-01); clicking opens the Shadow Root Portal popover.
    function syncMessageToolbarButtons() {
      if (activeSnapshot.settings?.showSummaryPillsByDefault === false || !getCurrentConversationId()) {
        clearMountedToolbarButtons();
        return;
      }

      const itemsByMessage = new Map();
      for (const entry of anchoredRanges.values()) {
        const key = entry.runtime.messageKey;
        if (!itemsByMessage.has(key)) itemsByMessage.set(key, []);
        itemsByMessage.get(key).push(entry.item);
      }

      const activeRows = new Set();
      const msg = t();

      for (const rt of currentRuntimes) {
        if (rt.role === 'thinking') continue;
        const loc = findMessageActionRow(rt);
        if (!loc?.row) continue;

        const { row, insertBefore } = loc;
        activeRows.add(row);

        const msgItems = itemsByMessage.get(rt.messageKey) || [];
        const hasBookmark = msgItems.some(i => i.kind === 'bookmark');
        const count = msgItems.length;
        const label = count > 0
          ? (hasBookmark
              ? `${msg.actions?.bookmarked || 'Bookmarked'} · ${count}`
              : `${msg.drawerButton || 'Notes'} (${count})`)
          : (msg.actions?.bookmarkMessage || msg.actions?.bookmark || 'Bookmark');
        const sig = `${rt.messageKey}|${hasBookmark ? 1 : 0}|${count}|${label}`;

        let entry = mountedToolbarBtns.get(row);
        if (!entry || !entry.btn.isConnected || entry.btn.parentElement !== row) {
          if (entry?.btn) {
            try { entry.btn.remove(); } catch {}
          }
          const btn = doc.createElement('button');
          btn.type = 'button';
          btn.setAttribute('data-ptmod-annotations-toolbar-btn', 'true');
          btn.setAttribute('data-ptmod-annotations-ignore', 'true');
          btn.setAttribute('translate', 'no');
          btn.addEventListener('mouseenter', () => {
            const current = mountedToolbarBtns.get(row);
            if (current?.label) showHoverTooltip(btn, current.label);
          });
          btn.addEventListener('focus', () => {
            const current = mountedToolbarBtns.get(row);
            if (current?.label) showHoverTooltip(btn, current.label);
          });
          btn.addEventListener('mouseleave', hideHoverTooltip);
          btn.addEventListener('blur', hideHoverTooltip);
          btn.addEventListener('pointerdown', hideHoverTooltip);
          btn.addEventListener('click', e => {
            e.stopPropagation();
            hideHoverTooltip();
            const current = mountedToolbarBtns.get(row);
            if (!current) return;
            const rect = btn.getBoundingClientRect();
            const popTop = rect.top > 280 ? rect.top - 240 : rect.bottom + 8;
            const popLeft = Math.max(12, rect.left - 24);
            if (current.msgItems.length > 0) {
              openMessageSummaryPopover(current.rt, current.msgItems, { top: popTop, left: popLeft });
            } else {
              openBookmarkCreatePopover(current.rt, { top: popTop, left: popLeft });
            }
          });
          if (insertBefore && insertBefore.parentElement === row) {
            row.insertBefore(btn, insertBefore);
          } else {
            row.appendChild(btn);
          }
          entry = { btn, rt, msgItems, label, sig: '' };
          mountedToolbarBtns.set(row, entry);
        }

        entry.rt = rt;
        entry.msgItems = msgItems;
        entry.label = label;

        if (entry.sig !== sig) {
          entry.sig = sig;
          entry.btn.className = `ptmod-annotations-action-btn${hasBookmark ? ' is-bookmarked' : ''}${count > 0 ? ' has-items' : ''}`;
          entry.btn.setAttribute('aria-label', label);
          entry.btn.removeAttribute('title');
          if (count > 0) entry.btn.setAttribute('data-count', String(count));
          else entry.btn.removeAttribute('data-count');
          clearNode(entry.btn);
          entry.btn.appendChild(createBookmarkSvg(hasBookmark));
        }
      }

      for (const [row, entry] of mountedToolbarBtns.entries()) {
        if (!activeRows.has(row) || !row.isConnected) {
          try { entry.btn.remove(); } catch {}
          mountedToolbarBtns.delete(row);
        }
      }
    }

    function closePopover(force = false) {
      if (!activePopover) return;
      if (!force && activePopover.dirty) {
        const msg = t();
        if (!globalScope.confirm?.(msg.dialogs?.unsavedTitle || 'Discard unsaved changes?')) return;
      }
      activePopover = null;
      clearNode(popoverSlot);
    }

    function positionBox(x, y, width = 320, height = 220) {
      const vw = globalScope.innerWidth || 1200;
      const vh = globalScope.innerHeight || 800;
      return {
        left: Math.max(12, Math.min(vw - width - 12, x)),
        top: Math.max(48, Math.min(vh - height - 12, y))
      };
    }

    function openEditPopover(item, anchorRect, { bannerText = '' } = {}) {
      closePopover(true);
      const msg = t();
      const draft = {
        color: item.color,
        note: item.note || '',
        tags: [...(item.tags || [])],
        dirty: false
      };
      activePopover = { kind: 'edit', item, get dirty() { return draft.dirty; } };
      const pos = positionBox(anchorRect.left, anchorRect.bottom + 8);

      async function save() {
        const res = await sendRpc(
          'updateAnnotation',
          { id: item.id, patch: { color: draft.color, note: draft.note, tags: draft.tags } },
          { expectedItemVersion: item.itemVersion }
        ).catch(err => ({ ok: false, error: { message: err.message } }));
        if (!res?.ok) {
          showToast(res?.error?.code === 'REVISION_CONFLICT' ? msg.toasts?.saveConflict : (res?.error?.message || 'Save failed'));
          return;
        }
        draft.dirty = false;
        closePopover(true);
        showToast(msg.toasts?.saved || 'Saved', { durationMs: 1600 });
        await refreshSnapshot();
      }

      function renderPop() {
        clearNode(popoverSlot);
        const tagInput = createEl(doc, 'input', {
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
                renderPop();
              }
            }
          }
        });

        const textarea = createEl(doc, 'textarea', {
          className: 'ptmod-annotations-textarea',
          rows: 3,
          placeholder: item.kind === 'bookmark' ? msg.placeholders?.bookmarkNote : msg.placeholders?.note,
          onInput: e => { draft.note = e.target.value; draft.dirty = true; },
          onKeyDown: e => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              e.stopPropagation();
              save();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              closePopover(false);
            }
          }
        });
        textarea.value = draft.note;

        const excerpt = item.anchor?.type === 'text' ? item.anchor.quote : (item.anchor?.excerpt || '');
        const box = createEl(
          doc,
          'div',
          {
            className: 'ptmod-annotations-popover',
            style: { left: `${pos.left}px`, top: `${pos.top}px` }
          },
          bannerText ? createEl(doc, 'div', { className: 'ptmod-annotations-banner ptmod-annotations-banner--info', text: bannerText }) : null,
          createEl(
            doc,
            'div',
            { className: 'ptmod-annotations-card-head' },
            createEl(
              doc,
              'div',
              { className: 'ptmod-annotations-color-row' },
              ...BOOT.colorIds.map(c =>
                createEl(doc, 'button', {
                  type: 'button',
                  className: `ptmod-annotations-dot ptmod-annotations-dot--${c}${draft.color === c ? ' is-active' : ''}`,
                  'aria-label': msg.colors?.[c] || c,
                  onClick: () => { draft.color = c; draft.dirty = true; renderPop(); }
                })
              )
            ),
            createEl(doc, 'button', {
              type: 'button',
              className: 'ptmod-annotations-btn ptmod-annotations-btn--danger',
              text: msg.actions?.delete,
              onClick: async () => {
                const res = await sendRpc('deleteAnnotation', { id: item.id }, { expectedItemVersion: item.itemVersion }).catch(() => null);
                if (res?.ok) {
                  draft.dirty = false;
                  closePopover(true);
                  showToast(msg.toasts?.deletedUndo || 'Deleted', { undoId: item.id, durationMs: 8000 });
                  await refreshSnapshot();
                }
              }
            })
          ),
          textarea,
          createEl(
            doc,
            'div',
            { className: 'ptmod-annotations-tags-edit' },
            ...draft.tags.map(tag =>
              createEl(
                doc,
                'span',
                { className: 'ptmod-annotations-tag' },
                `#${tag}`,
                createEl(doc, 'button', {
                  type: 'button',
                  className: 'ptmod-annotations-tag-x',
                  text: '×',
                  onClick: () => { draft.tags = draft.tags.filter(x => x !== tag); draft.dirty = true; renderPop(); }
                })
              )
            ),
            tagInput
          ),
          createEl(
            doc,
            'div',
            { className: 'ptmod-annotations-card-actions' },
            createEl(doc, 'button', { type: 'button', className: 'ptmod-annotations-btn ptmod-annotations-btn--primary', text: msg.actions?.save, onClick: save }),
            createEl(doc, 'button', {
              type: 'button',
              className: 'ptmod-annotations-btn ptmod-annotations-btn--ghost',
              text: msg.actions?.copy,
              onClick: async () => {
                const textToCopy = draft.note.trim() ? `${excerpt}\n\n${draft.note.trim()}` : excerpt;
                try { await globalScope.navigator.clipboard.writeText(textToCopy); showToast(msg.toasts?.copied); } catch {}
              }
            }),
            createEl(doc, 'button', {
              type: 'button',
              className: 'ptmod-annotations-btn ptmod-annotations-btn--ghost',
              text: msg.actions?.quoteToComposer,
              onClick: async () => {
                const formatted = draft.note.trim()
                  ? `> ${excerpt.replace(/\n/g, '\n> ')}\n\n${draft.note.trim()}`
                  : `> ${excerpt.replace(/\n/g, '\n> ')}`;
                const res = await composerAdapter?.insertQuote({ expectedConversationId: getCurrentConversationId(), text: formatted });
                if (res?.status === 'inserted') showToast(msg.toasts?.quotedInserted);
                else {
                  try { await globalScope.navigator.clipboard.writeText(formatted); } catch {}
                  showToast(msg.toasts?.quotedFallback);
                }
              }
            }),
            createEl(doc, 'button', { type: 'button', className: 'ptmod-annotations-btn ptmod-annotations-btn--ghost', text: msg.actions?.close, onClick: () => closePopover(false) })
          )
        );
        popoverSlot.appendChild(box);
      }

      renderPop();
    }

    function openConflictPicker(conflicts, anchorRect) {
      closePopover(true);
      const msg = t();
      activePopover = { kind: 'conflict', dirty: false };
      const pos = positionBox(anchorRect.left, anchorRect.bottom + 8);
      clearNode(popoverSlot);
      popoverSlot.appendChild(
        createEl(
          doc,
          'div',
          { className: 'ptmod-annotations-popover', style: { left: `${pos.left}px`, top: `${pos.top}px` } },
          createEl(doc, 'div', { className: 'ptmod-annotations-banner ptmod-annotations-banner--warn', text: msg.toasts?.overlapMulti }),
          ...conflicts.map(item =>
            createEl(
              doc,
              'button',
              {
                type: 'button',
                className: `ptmod-annotations-card ptmod-annotations-color-${item.color}`,
                style: { textAlign: 'left', width: '100%' },
                onClick: () => openEditPopover(item, anchorRect)
              },
              createEl(doc, 'div', { className: 'ptmod-annotations-quote', text: item.anchor?.quote || '' }),
              item.note ? createEl(doc, 'div', { className: 'ptmod-annotations-note', text: item.note }) : null
            )
          ),
          createEl(doc, 'button', { type: 'button', className: 'ptmod-annotations-btn ptmod-annotations-btn--ghost', text: msg.actions?.cancel, onClick: () => closePopover(true) })
        )
      );
    }

    function openBookmarkCreatePopover(runtime, posHint) {
      if (isMessageStreaming(runtime.containerEl)) {
        showToast(t().toasts?.streamingBlocked);
        return;
      }
      closePopover(true);
      const msg = t();
      const pos = positionBox(posHint.left, posHint.top);
      let color = activeSnapshot.settings?.defaultColor || 'sky';
      let note = '';
      activePopover = { kind: 'bookmark', get dirty() { return note.trim().length > 0; } };

      const ta = createEl(doc, 'textarea', {
        className: 'ptmod-annotations-textarea',
        rows: 3,
        placeholder: msg.placeholders?.bookmarkNote,
        onInput: e => { note = e.target.value; }
      });

      clearNode(popoverSlot);
      popoverSlot.appendChild(
        createEl(
          doc,
          'div',
          { className: 'ptmod-annotations-popover', style: { left: `${pos.left}px`, top: `${pos.top}px` } },
          createEl(doc, 'div', { className: 'ptmod-annotations-subpane-title', text: msg.actions?.bookmark }),
          ta,
          createEl(
            doc,
            'div',
            { className: 'ptmod-annotations-card-actions' },
            createEl(doc, 'button', {
              type: 'button',
              className: 'ptmod-annotations-btn ptmod-annotations-btn--primary',
              text: msg.actions?.save,
              onClick: async () => {
                const res = await sendRpc('createAnnotation', {
                  scopeId: runtime.scopeId,
                  conversationId: runtime.conversationId,
                  conversationTitle: getConversationTitle(doc, runtime.conversationId),
                  kind: 'bookmark',
                  color,
                  note,
                  tags: [],
                  anchor: {
                    type: 'message',
                    message: messageLocator(runtime),
                    excerpt: runtime.projection.text.slice(0, 240)
                  }
                }).catch(() => null);
                if (res?.ok) {
                  note = '';
                  closePopover(true);
                  showToast(msg.toasts?.saved);
                  await refreshSnapshot();
                } else {
                  showToast(res?.error?.message || 'Bookmark failed');
                }
              }
            }),
            createEl(doc, 'button', { type: 'button', className: 'ptmod-annotations-btn ptmod-annotations-btn--ghost', text: msg.actions?.cancel, onClick: () => closePopover(true) })
          )
        )
      );
    }

    function openMessageSummaryPopover(runtime, items, posHint) {
      closePopover(true);
      const msg = t();
      const pos = positionBox(posHint.left, posHint.top, 330, 260);
      activePopover = { kind: 'summary', dirty: false };
      const hasBookmark = items.some(i => i.kind === 'bookmark');

      clearNode(popoverSlot);
      popoverSlot.appendChild(
        createEl(
          doc,
          'div',
          { className: 'ptmod-annotations-popover', style: { left: `${pos.left}px`, top: `${pos.top}px`, maxHeight: '320px', overflowY: 'auto' } },
          createEl(
            doc,
            'div',
            { className: 'ptmod-annotations-card-head' },
            createEl(doc, 'span', { className: 'ptmod-annotations-subpane-title', text: `${msg.appTitle} (${items.length})` }),
            createEl(
              doc,
              'div',
              { className: 'ptmod-annotations-row' },
              !hasBookmark
                ? createEl(doc, 'button', {
                    type: 'button',
                    className: 'ptmod-annotations-btn ptmod-annotations-btn--ghost',
                    text: `+ ${msg.actions?.bookmark}`,
                    onClick: () => openBookmarkCreatePopover(runtime, posHint)
                  })
                : null,
              createEl(doc, 'button', { type: 'button', className: 'ptmod-annotations-btn ptmod-annotations-btn--ghost', text: '×', onClick: () => closePopover(true) })
            )
          ),
          ...items.map(item =>
            createEl(
              doc,
              'div',
              {
                className: `ptmod-annotations-card ptmod-annotations-color-${item.color}`,
                onClick: () => openEditPopover(item, { left: pos.left, bottom: pos.top })
              },
              createEl(doc, 'div', { className: 'ptmod-annotations-quote', text: item.anchor?.type === 'text' ? item.anchor.quote : (item.anchor?.excerpt || '') }),
              item.note ? createEl(doc, 'div', { className: 'ptmod-annotations-note', text: item.note }) : null
            )
          )
        )
      );
    }

    function resolveSelectionInMessage() {
      const sel = doc.getSelection?.();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
      const range = sel.getRangeAt(0);
      const startNode = range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;
      const endNode = range.endContainer.nodeType === 3 ? range.endContainer.parentElement : range.endContainer;
      if (!startNode || !endNode) return null;

      // Locate single owning message runtime (reject cross-message selections)
      const owner = currentRuntimes.find(rt => rt.contentEl.contains(startNode) && rt.contentEl.contains(endNode));
      if (!owner) return null;
      if (isMessageStreaming(owner.containerEl)) return { streamingBlocked: true };

      const freshProjection = buildTextProjection(owner.contentEl);
      owner.projection = freshProjection;
      owner.messageFingerprint = freshProjection.fingerprint;
      owner.messageKey = `${owner.role}:${freshProjection.fingerprint}`;

      const mapped = domRangeToOffsets(freshProjection, range);
      if (!mapped) return null;
      const rect = range.getBoundingClientRect();
      return { runtime: owner, mapped, rect };
    }

    function hideToolbar() {
      currentSelectionDraft = null;
      clearNode(toolbarSlot);
    }

    async function commitSelectionHighlight(selectionInfo, { color, openEditor = false }) {
      const msg = t();
      if (!selectionInfo) return;
      if (selectionInfo.streamingBlocked) {
        showToast(msg.toasts?.streamingBlocked);
        return;
      }

      const { runtime, mapped, rect } = selectionInfo;
      hideToolbar();

      const candidate = {
        scopeId: runtime.scopeId,
        conversationId: runtime.conversationId,
        conversationTitle: getConversationTitle(doc, runtime.conversationId),
        kind: 'highlight',
        color: color || activeSnapshot.settings?.defaultColor || 'amber',
        note: '',
        tags: [],
        anchor: {
          type: 'text',
          message: messageLocator(runtime),
          quote: mapped.quote,
          prefix: mapped.prefix,
          suffix: mapped.suffix,
          startOffset: mapped.startOffset,
          endOffset: mapped.endOffset
        }
      };

      // Non-overlapping rule checked ONLY on explicit user commit (C08 / P1-11)
      const localConflicts = findOverlappingHighlights(activeSnapshot.items || [], candidate);
      if (localConflicts.length === 1) {
        openEditPopover(localConflicts[0], rect, { bannerText: msg.toasts?.overlapSingle });
        return;
      }
      if (localConflicts.length > 1) {
        openConflictPicker(localConflicts, rect);
        return;
      }

      const idempotencyKey = `cr_${runtime.conversationId}_${mapped.startOffset}_${mapped.endOffset}_${Date.now()}`;
      const res = await sendRpc('createAnnotation', candidate, { idempotencyKey }).catch(err => ({
        ok: false,
        error: { message: err.message }
      }));

      if (!res?.ok) {
        if (res?.error?.code === 'OVERLAP' && Array.isArray(res.error.details?.conflictingIds)) {
          const hitItems = (activeSnapshot.items || []).filter(i => res.error.details.conflictingIds.includes(i.id));
          if (hitItems.length === 1) openEditPopover(hitItems[0], rect, { bannerText: msg.toasts?.overlapSingle });
          else if (hitItems.length > 1) openConflictPicker(hitItems, rect);
          return;
        }
        showToast(res?.error?.message || 'Create failed');
        return;
      }

      doc.getSelection?.()?.removeAllRanges();
      await refreshSnapshot();
      if (openEditor && res.result?.item) {
        openEditPopover(res.result.item, rect);
      }
    }

    function showSelectionToolbar(selectionInfo) {
      clearNode(toolbarSlot);
      if (!selectionInfo || selectionInfo.streamingBlocked) return;
      currentSelectionDraft = selectionInfo;
      const msg = t();
      const top = selectionInfo.rect.top > 96 ? selectionInfo.rect.top - 42 : selectionInfo.rect.bottom + 8;
      const left = Math.max(12, Math.min((globalScope.innerWidth || 1200) - 260, selectionInfo.rect.left));

      const bar = createEl(
        doc,
        'div',
        {
          className: 'ptmod-annotations-toolbar',
          style: { left: `${left}px`, top: `${top}px` },
          onMouseDown: e => e.preventDefault() // Never steal selection focus or block Cmd/Ctrl+C
        },
        ...BOOT.colorIds.map(c =>
          createEl(doc, 'button', {
            type: 'button',
            className: `ptmod-annotations-dot ptmod-annotations-dot--${c}`,
            'aria-label': msg.colors?.[c] || c,
            onClick: () => void commitSelectionHighlight(selectionInfo, { color: c, openEditor: false })
          })
        ),
        createEl(doc, 'button', {
          type: 'button',
          className: 'ptmod-annotations-btn ptmod-annotations-btn--ghost',
          text: msg.actions?.annotate || 'Note',
          onClick: () => void commitSelectionHighlight(selectionInfo, { color: activeSnapshot.settings?.defaultColor || 'amber', openEditor: true })
        }),
        createEl(doc, 'button', {
          type: 'button',
          className: 'ptmod-annotations-btn ptmod-annotations-btn--ghost',
          text: msg.actions?.copy || 'Copy',
          onClick: async () => {
            try { await globalScope.navigator.clipboard.writeText(selectionInfo.mapped.quote); showToast(msg.toasts?.copied); } catch {}
            hideToolbar();
          }
        })
      );
      toolbarSlot.appendChild(bar);
    }

    function hitTestHighlightAtPoint(x, y) {
      // 1. Prefer CSS.highlights.highlightsFromPoint when available (Chrome 140+)
      if (typeof globalScope.CSS?.highlights?.highlightsFromPoint === 'function') {
        try {
          const hits = globalScope.CSS.highlights.highlightsFromPoint(x, y) || [];
          for (const h of hits) {
            for (const range of h.ranges || []) {
              const id = rangeToId.get(range);
              if (id && anchoredRanges.has(id)) return anchoredRanges.get(id);
            }
          }
        } catch {}
      }

      // 2. Fallback: caretPositionFromPoint -> caretRangeFromPoint + projection half-open check + local rects
      let caretNode = null;
      let caretOffset = 0;
      if (typeof doc.caretPositionFromPoint === 'function') {
        const pos = doc.caretPositionFromPoint(x, y);
        if (pos) { caretNode = pos.offsetNode; caretOffset = pos.offset; }
      } else if (typeof doc.caretRangeFromPoint === 'function') {
        const r = doc.caretRangeFromPoint(x, y);
        if (r) { caretNode = r.startContainer; caretOffset = r.startOffset; }
      }

      for (const entry of anchoredRanges.values()) {
        if (!entry.range) continue;
        const rects = entry.range.getClientRects();
        let inRect = false;
        for (let i = 0; i < rects.length; i++) {
          const r = rects[i];
          if (x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 1) {
            inRect = true;
            break;
          }
        }
        if (!inRect) continue;
        if (caretNode && entry.runtime.contentEl.contains(caretNode)) {
          const off = domPointToOffset(entry.runtime.projection, caretNode, caretOffset);
          if (off >= entry.startOffset && off <= entry.endOffset) return entry;
        } else {
          return entry;
        }
      }
      return null;
    }

    function showPulseOverlay(rects) {
      clearNode(pulseLayer);
      for (const r of rects) {
        if (r.width <= 0 || r.height <= 0) continue;
        pulseLayer.appendChild(
          createEl(doc, 'div', {
            className: 'ptmod-annotations-pulse-rect',
            style: {
              left: `${r.left - 2}px`,
              top: `${r.top - 2}px`,
              width: `${r.width + 4}px`,
              height: `${r.height + 4}px`
            }
          })
        );
      }
      setTimeout(() => clearNode(pulseLayer), 1900);
    }

    const waitForRender = ms => new Promise(resolve => setTimeout(resolve, ms));

    function jumpIsCurrent(task) {
      return !disposed && activeJumpOp === task && getCurrentConversationId() === task.conversationId;
    }

    async function findJumpTarget(task, item) {
      const expanded = new WeakSet();
      let requestedPage = '';
      let searchingNewer = false;
      let settledSince = 0;
      // The mutation observer refreshes the ranges as React mounts each batch.
      // Do not re-project every message on each timer tick.
      repaintHighlightsAndPills();
      while (jumpIsCurrent(task) && Date.now() < task.expiresAt) {
        if (rafRepaint) repaintHighlightsAndPills();
        const entry = anchoredRanges.get(item.id);
        if (entry?.runtime.contentEl.isConnected) return entry;

        const { view, older, newer, busy } = conversationPage(doc, task.conversationId);
        if (view && !busy) {
          if (item.anchor.message.role === 'thinking') {
            const triggers = [...view.querySelectorAll('[data-testid="thinking-collapsible-trigger"][aria-expanded="false"]')]
              .filter(el => !expanded.has(el) && !el.closest(excludedConversationRoots));
            if (triggers.length) {
              for (const trigger of triggers) {
                expanded.add(trigger);
                trigger.click();
              }
              await waitForRender(250);
              continue;
            }
          }

          // Each manual load prepends a batch without losing the reading position.
          // The role-specific messageIndex is relative to the mounted batch.
          const loadingOlder = older && !searchingNewer;
          if (loadingOlder || newer) {
            const edge = loadingOlder ? currentRuntimes[0] : currentRuntimes.at(-1);
            const page = [loadingOlder ? 'older' : 'newer', older?.getAttribute('aria-label'), currentRuntimes.length, edge?.messageKey].join('|');
            if (requestedPage !== page) {
              requestedPage = page;
              if (loadingOlder) {
                older.click();
              } else {
                // A detached window loads newer rows at its bottom sentinel.
                searchingNewer = true;
                newer.scrollIntoView({ block: 'start', behavior: 'instant' });
              }
            }
          } else if (currentRuntimes.length) {
            // The last batch and its markdown can mount in separate commits.
            settledSince ||= Date.now();
            if (Date.now() - settledSince >= 300) break;
          }
        }
        await waitForRender(100);
      }
      return null;
    }

    async function focusJumpTarget(task, entry) {
      const reducedMotion = Boolean(globalScope.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
      const scroller = findScrollContainer(entry.runtime.contentEl);
      const center = scroller === doc.scrollingElement
        ? globalScope.innerHeight / 2
        : scroller.getBoundingClientRect().top + scroller.clientHeight / 2;
      const distant = Math.abs(entry.runtime.containerEl.getBoundingClientRect().top - center) > scroller.clientHeight;
      // A long smooth scroll may still be running when the range is measured.
      const instant = reducedMotion || distant;
      entry.runtime.containerEl.scrollIntoView({ behavior: instant ? 'instant' : 'smooth', block: 'center' });
      await waitForRender(instant ? 50 : 320);
      if (!jumpIsCurrent(task)) return false;

      // React can replace the target during scrolling. Never pulse a detached range.
      entry = anchoredRanges.get(task.annotationId);
      if (!entry?.runtime.contentEl.isConnected) return false;
      if (entry.range) {
        const firstRect = entry.range.getClientRects()[0];
        if (!firstRect) return false;
        const top = scroller.scrollTop + firstRect.top - center;
        scroller.scrollTo({ top: Math.max(0, top), behavior: instant ? 'instant' : 'smooth' });
        await waitForRender(instant ? 20 : 240);
        if (!jumpIsCurrent(task)) return false;
        entry = anchoredRanges.get(task.annotationId);
        if (!entry?.runtime.contentEl.isConnected) return false;
      }
      const rects = entry.range ? [...entry.range.getClientRects()] : [entry.runtime.containerEl.getBoundingClientRect()];
      if (!rects.length) return false;
      showPulseOverlay(rects);
      return true;
    }

    async function executeJumpTask(task) {
      if (!task || disposed || activeJumpOp?.operationId === task.operationId || Date.now() >= task.expiresAt) return;
      activeJumpOp = task;
      const curConv = getCurrentConversationId();
      if (curConv !== task.conversationId) {
        // Prefer sidebar SPA link click, fallback to location.assign (Sidecar holds task across reload!)
        const link = doc.querySelector(`a[href="/c/${CSS.escape(task.conversationId)}"], a[href^="/c/${CSS.escape(task.conversationId)}?"]`);
        if (!link) {
          globalScope.location.assign(`/c/${encodeURIComponent(task.conversationId)}`);
          return;
        }
        link.click();
        while (!disposed && activeJumpOp === task && getCurrentConversationId() === curConv && Date.now() < task.expiresAt) {
          await waitForRender(100);
        }
      }

      // A claimed jump may arrive before the first snapshot after a reload.
      if (jumpIsCurrent(task) && !activeSnapshot.items.some(i => i.id === task.annotationId)) {
        await refreshSnapshot();
      }
      if (disposed || activeJumpOp !== task) return;
      const item = activeSnapshot.items.find(i => i.id === task.annotationId && i.conversationId === task.conversationId);
      let status = 'failed';
      if (item && jumpIsCurrent(task)) {
        const entry = await findJumpTarget(task, item);
        if (entry && jumpIsCurrent(task) && await focusJumpTarget(task, entry)) status = 'completed';
      }
      if (disposed || activeJumpOp !== task) return;

      if (!jumpIsCurrent(task)) status = 'cancelled';
      if (status === 'failed') {
        const { toasts } = t();
        const st = anchorStates.get(task.annotationId);
        if (st === 'pending') showToast(toasts.jumpPending);
        else showToast(st === 'ambiguous' ? toasts.jumpAmbiguous : toasts.jumpNotFound);
      }
      await sendRpc('ackJump', { operationId: task.operationId, status }).catch(() => {});
    }

    function updateDrawer(convId) {
      // Restoring a tab or changing routes does not change the annotation revision.
      // The drawer belongs to this window, even if the snapshot predates navigation.
      drawerPanel?.update({
        ...activeSnapshot,
        defaultWindowId: BOOT.windowId,
        windows: [{ windowId: BOOT.windowId, scopeId: 'local', conversationId: convId || null }]
      });
    }

    function toggleDrawer(forceState) {
      drawerOpen = typeof forceState === 'boolean' ? forceState : !drawerOpen;
      clearNode(drawerSlot);
      const convId = getCurrentConversationId();
      const convCount = (activeSnapshot.items || []).filter(i => i.conversationId === convId).length;
      if (!drawerOpen) {
        drawerPanel?.dispose();
        drawerPanel = null;
        syncOverviewPanelEntry(convCount);
        return;
      }
      const shell = createEl(doc, 'div', { className: 'ptmod-annotations-drawer-shell' });
      drawerSlot.appendChild(shell);
      drawerPanel = globalScope.__ptmodCreateAnnotationsPanel({
        doc,
        root: shell,
        mode: 'drawer',
        messagesByLang: BOOT.messagesByLang,
        colorIds: BOOT.colorIds,
        anchorStatesMap: anchorStates,
        onClose: () => toggleDrawer(false),
        transport: {
          updateAnnotation: (id, patch, opts = {}) =>
            sendRpc('updateAnnotation', { id, patch }, { expectedItemVersion: opts.expectedItemVersion }),
          deleteAnnotation: (id, opts = {}) =>
            sendRpc('deleteAnnotation', { id }, { expectedItemVersion: opts.expectedItemVersion }),
          restoreAnnotation: id => sendRpc('restoreAnnotation', { id }),
          updateSettings: patch => sendRpc('updateSettings', patch),
          requestJump: params => sendRpc('requestJump', params),
          requestQuote: params => sendRpc('requestQuote', params),
          exportMarkdown: params => sendRpc('exportCurrentMarkdown', params)
        }
      });
      updateDrawer(convId);
      syncOverviewPanelEntry(convCount);
    }

    async function refreshSnapshot() {
      const res = await sendRpc('getWindowSnapshot').catch(() => null);
      if (!res?.ok || !res.result) return;
      if (res.revision < activeSnapshot.revision) return;
      activeSnapshot = {
        ...activeSnapshot,
        ...res.result,
        revision: res.revision,
        resolvedLanguage: res.resolvedLanguage || activeSnapshot.resolvedLanguage
      };
      savedTitles.clear();
      for (const c of activeSnapshot.conversations) {
        if (c.scopeId === 'local') savedTitles.set(c.conversationId, c.title);
      }
      scheduleRepaint();
    }

    function changedSidebarTitles(currentId) {
      // A conversation can be renamed in the sidebar without opening it.
      // Only send changes for local conversations that already have annotations.
      const changes = [];
      if (!savedTitles.size) return changes;
      const seen = new Set();
      for (const row of doc.querySelectorAll(`${conversationRow}[data-cascade-id]`)) {
        const conversationId = row.getAttribute('data-cascade-id');
        if (seen.has(conversationId) || !savedTitles.has(conversationId)) continue;
        const title = rowTitle(row);
        if (!title) continue;
        seen.add(conversationId);
        // A snapshot may contain a newer name from another window. Don't
        // write an unchanged, stale row back on every heartbeat.
        const previous = observedTitles.get(row);
        if (previous?.conversationId === conversationId && previous.title === title) continue;
        observedTitles.set(row, { conversationId, title });
        if (conversationId === currentId || title === savedTitles.get(conversationId)) continue;
        changes.push({ conversationId, title });
        if (changes.length === MAX_SIDEBAR_TITLES) break;
      }
      return changes;
    }

    function reportContext({ repainting = false } = {}) {
      const convId = getCurrentConversationId();
      const title = getConversationTitle(doc, convId);
      sendRpc('reportWindowContext', {
        scopeId: 'local',
        conversationId: convId || null,
        positions: convId === lastConversationId ? activeSnapshot.positions : undefined,
        conversationTitle: title,
        sidebarTitles: changedSidebarTitles(convId),
        pageLanguage: doc.documentElement.lang || globalScope.navigator?.language || '',
        focused: doc.hasFocus?.() !== false,
        visible: doc.visibilityState !== 'hidden'
      }).catch(() => {});

      if (convId !== lastConversationId) {
        lastConversationId = convId;
        closePopover(true);
        hideToolbar();
        if (!repainting) scheduleRepaint();
        if (!convId) return;
        sendRpc('claimPendingJump')
          .then(res => {
            if (convId === getCurrentConversationId() && res?.ok && res.result?.jump) {
              void executeJumpTask(res.result.jump);
            }
          })
          .catch(() => {});
      }
    }

    // Event listeners
    const onMouseUp = e => {
      if (portalHost.contains(e.target)) return;
      setTimeout(() => {
        if (activeSnapshot.settings?.triggerMode === 'hotkey') return;
        const info = resolveSelectionInMessage();
        if (info && !info.streamingBlocked) showSelectionToolbar(info);
        else hideToolbar();
      }, 10);
    };

    const onClick = e => {
      if (portalHost.contains(e.target)) return;
      const sel = doc.getSelection?.();
      if (sel && !sel.isCollapsed) return;
      // Preserve native links, buttons, and code copy controls (P1-05)
      if (e.target?.closest?.('a, button, input, textarea, [role="button"]')) return;

      const hit = hitTestHighlightAtPoint(e.clientX, e.clientY);
      if (hit) {
        const rects = hit.range?.getClientRects?.();
        const rect = rects && rects.length ? rects[0] : { left: e.clientX, bottom: e.clientY };
        openEditPopover(hit.item, rect);
      } else {
        closePopover(false);
        hideToolbar();
      }
    };

    const onKeyDown = e => {
      if (e.key === 'Escape') {
        if (activePopover) closePopover(false);
        else if (currentSelectionDraft) hideToolbar();
        else if (drawerOpen) toggleDrawer(false);
        return;
      }
      if (isEditableTarget(e.target)) return;
      const hotkeys = activeSnapshot.settings?.hotkeys || {};

      if (matchesHotkeyEvent(e, hotkeys.toggleDrawer)) {
        e.preventDefault();
        toggleDrawer();
        return;
      }
      if (matchesHotkeyEvent(e, hotkeys.highlight)) {
        const info = resolveSelectionInMessage();
        if (info) {
          e.preventDefault();
          void commitSelectionHighlight(info, { color: activeSnapshot.settings?.defaultColor || 'amber', openEditor: false });
        }
        return;
      }
      if (matchesHotkeyEvent(e, hotkeys.annotate)) {
        const info = resolveSelectionInMessage();
        if (info) {
          e.preventDefault();
          void commitSelectionHighlight(info, { color: activeSnapshot.settings?.defaultColor || 'amber', openEditor: true });
        }
      }
    };

    const onFocusOrVis = () => reportContext();
    const onScrollHideTooltip = () => hideHoverTooltip();

    doc.addEventListener('mouseup', onMouseUp, true);
    doc.addEventListener('click', onClick, true);
    doc.addEventListener('keydown', onKeyDown, true);
    globalScope.addEventListener('scroll', onScrollHideTooltip, true);
    globalScope.addEventListener('focus', onFocusOrVis);
    doc.addEventListener('visibilitychange', onFocusOrVis);

    const isOwnLightDomMutation = rec => {
      const ownSel = '[data-ptmod-annotations-toolbar-btn], [data-ptmod-annotations-overview-row]';
      if (rec.target?.nodeType === 1 && rec.target.closest?.(ownSel)) return true;
      if (rec.type === 'childList') {
        const changed = [...(rec.addedNodes || []), ...(rec.removedNodes || [])];
        if (changed.length > 0 && changed.every(n => n.nodeType === 1 && (n.hasAttribute?.('data-ptmod-annotations-toolbar-btn') || n.hasAttribute?.('data-ptmod-annotations-overview-row')))) {
          return true;
        }
      }
      return false;
    };

    const observer = new MutationObserver(records => {
      let relevant = false;
      for (const rec of records) {
        if (portalHost.contains(rec.target) || isOwnLightDomMutation(rec)) continue;
        relevant = true;
        const msgEl = rec.target?.nodeType === 1
          ? rec.target.closest?.('[data-testid="agent-response"], [data-testid="user-input-step"]')
          : rec.target?.parentElement?.closest?.('[data-testid="agent-response"], [data-testid="user-input-step"]');
        if (msgEl) mutationTimes.set(msgEl, Date.now());
      }
      if (relevant) scheduleRepaint();
    });
    observer.observe(doc.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['data-streaming', 'class', 'data-agy-theme', 'data-agy-translate-hidden', 'aria-busy', 'aria-disabled', 'data-cascade-id'] });

    const instance = {
      version: BOOT.version,
      bundleHash: BOOT.bundleHash,
      generation: BOOT.generation,
      active: true,
      onHostMessage(msg) {
        if (!msg || disposed) return;
        if (msg.type === 'rpcResponse' && msg.payload) {
          const p = pendingRpc.get(msg.payload.requestId);
          if (p) {
            clearTimeout(p.timer);
            pendingRpc.delete(msg.payload.requestId);
            p.resolve(msg.payload);
          }
          return;
        }
        if (msg.type === 'stateChanged') {
          void refreshSnapshot();
          return;
        }
        if (msg.type === 'jumpToAnnotation' && msg.payload) {
          void executeJumpTask(msg.payload);
          return;
        }
        if (msg.type === 'quoteToComposer' && msg.payload) {
          const { operationId, expectedConversationId, text } = msg.payload;
          Promise.resolve(composerAdapter?.insertQuote({ expectedConversationId, text }) || { status: 'unsupported' })
            .then(res => sendRpc('ackQuote', { operationId, status: res.status }).catch(() => {}));
        }
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        instance.active = false;
        if (contextHeartbeat) clearInterval(contextHeartbeat);
        if (rafRepaint) cancelAnimationFrame(rafRepaint);
        if (toastTimer) clearTimeout(toastTimer);
        hideHoverTooltip();
        observer.disconnect();
        doc.removeEventListener('mouseup', onMouseUp, true);
        doc.removeEventListener('click', onClick, true);
        doc.removeEventListener('keydown', onKeyDown, true);
        globalScope.removeEventListener('scroll', onScrollHideTooltip, true);
        globalScope.removeEventListener('focus', onFocusOrVis);
        doc.removeEventListener('visibilitychange', onFocusOrVis);
        composerAdapter?.dispose();
        drawerPanel?.dispose();
        clearOverviewPanelEntry();
        clearMountedToolbarButtons();
        clearOwnCssHighlights();
        highlightStyleEl.remove();
        portalHost.remove();
      }
    };

    globalScope[BOOT.clientGlobal] = instance;
    reportContext();
    void refreshSnapshot();
    contextHeartbeat = setInterval(reportContext, 1500);
    return instance;
  }

  globalScope.__ptmodMountAnnotationsClient = mountAnnotationsClient;
})(typeof globalThis !== 'undefined' ? globalThis : window);
