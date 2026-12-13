// Independent Lexical-safe ComposerAdapter (never touches agy-powertools private globals).
// Verifies target conversation, avoids IME/inline-edit/subagent boxes, preserves existing draft,
// never dispatches Enter/send, and returns structured QuoteResult so caller falls back to clipboard if unverified.
(function (globalScope) {
  function findMainComposerEditor(doc) {
    const view = doc.querySelector('[data-testid="conversation-view"]');
    if (!view) return null;
    const candidates = [
      view.querySelector('[data-testid="agent-input-box"] [contenteditable="true"]'),
      view.querySelector('[aria-label="Message input"][contenteditable="true"]'),
      view.querySelector('[data-agy-original-aria-label="Message input"][contenteditable="true"]')
    ].filter(Boolean);

    for (const editor of candidates) {
      if (!editor.isConnected) continue;
      if (editor.closest('[data-agy-editor-slot]')) continue;
      if (editor.closest('[data-testid="subagent-tab-conversation"]')) continue;
      if (editor.closest('[data-testid="side-question-tab-conversation"]')) continue;
      return editor;
    }
    return null;
  }

  function createComposerAdapter({ doc = globalScope.document, getCurrentConversationId } = {}) {
    let isComposing = false;
    const onCompStart = () => { isComposing = true; };
    const onCompEnd = () => { isComposing = false; };
    doc.addEventListener('compositionstart', onCompStart, true);
    doc.addEventListener('compositionend', onCompEnd, true);

    async function insertQuote({ expectedConversationId = '', text = '' } = {}) {
      if (!text) return { status: 'unsupported' };
      if (isComposing) return { status: 'composing' };

      const currentConv = typeof getCurrentConversationId === 'function' ? getCurrentConversationId() : '';
      if (expectedConversationId && currentConv !== expectedConversationId) {
        return { status: 'wrong-conversation' };
      }

      const editor = findMainComposerEditor(doc);
      if (!editor) return { status: 'editor-unavailable' };

      const beforeText = editor.textContent || '';
      const prefix = beforeText.trim().length > 0 ? '\n\n' : '';
      const insertPayload = `${prefix}${text}\n`;

      try {
        editor.focus();
        const sel = doc.getSelection?.();
        if (sel) {
          const range = doc.createRange();
          range.selectNodeContents(editor);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }

        // Preferred path: synthetic paste event handled natively by Lexical's PASTE_COMMAND
        if (typeof globalScope.DataTransfer === 'function' && typeof globalScope.ClipboardEvent === 'function') {
          const dt = new globalScope.DataTransfer();
          dt.setData('text/plain', insertPayload);
          const pasteEvt = new globalScope.ClipboardEvent('paste', {
            clipboardData: dt,
            bubbles: true,
            cancelable: true
          });
          editor.dispatchEvent(pasteEvt);
        }

        await new Promise(r => setTimeout(r, 30));

        // Verify post-write conversation and actual Lexical state reflection in DOM
        const afterConv = typeof getCurrentConversationId === 'function' ? getCurrentConversationId() : '';
        if (expectedConversationId && afterConv !== expectedConversationId) {
          return { status: 'wrong-conversation' };
        }

        const afterText = editor.textContent || '';
        const probe = text.trim().slice(0, 24);
        if (afterText.length > beforeText.length && (!probe || afterText.includes(probe))) {
          return { status: 'inserted' };
        }
        return { status: 'unsupported' };
      } catch {
        return { status: 'unsupported' };
      }
    }

    function dispose() {
      doc.removeEventListener('compositionstart', onCompStart, true);
      doc.removeEventListener('compositionend', onCompEnd, true);
    }

    return { insertQuote, dispose };
  }

  globalScope.__ptmodCreateComposerAdapter = createComposerAdapter;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { createComposerAdapter, findMainComposerEditor };
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
