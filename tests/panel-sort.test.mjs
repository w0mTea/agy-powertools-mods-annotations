import test from 'node:test';
import assert from 'node:assert/strict';
import { MESSAGES } from '../lib/i18n.mjs';
import '../lib/shared/panel-ui.js';

// Exercise the actual panel controls and rendered card order without a browser dependency.
function createElement(tag) {
  return {
    tag, children: [], attrs: {},
    get firstChild() { return this.children[0]; },
    appendChild(child) { this.children.push(child); },
    removeChild(child) { this.children.splice(this.children.indexOf(child), 1); },
    setAttribute(name, value) { this.attrs[name] = value; },
    addEventListener(event, listener) { this[event] = listener; },
    findAll(name) {
      return [...(tag === name ? [this] : []), ...this.children.flatMap(child => child.findAll(name))];
    }
  };
}

function mount(snapshot) {
  const root = createElement('root');
  const changes = [];
  const panel = globalThis.__ptmodCreateAnnotationsPanel({
    doc: { createElement }, root, messagesByLang: MESSAGES,
    transport: { async updateSettings(patch) { changes.push(patch); return { ok: true }; } }
  });
  panel.update({
    windows: [{ scopeId: 'local', conversationId: 'a' }],
    ...snapshot
  });
  return {
    panel, changes,
    click: label => root.findAll('button').find(b => b.textContent === label).click(),
    quotes: () => root.findAll('blockquote').map(node => node.textContent),
    search: value => root.findAll('input')[0].input({ target: { value } })
  };
}

function item(id, day, messageIndex, startOffset, role = 'agent', conversationId = 'a') {
  const message = { messageIndex, role };
  const bookmark = startOffset === null;
  return {
    id, scopeId: 'local', conversationId, kind: bookmark ? 'bookmark' : 'highlight',
    createdAt: new Date(2026, 0, day).toISOString(),
    updatedAt: new Date(2026, 1, 10 - day).toISOString(),
    anchor: bookmark ? { type: 'message', message, excerpt: id } : { type: 'text', message, quote: id, startOffset }
  };
}

test('panel sorts by date added or conversation position in both directions, including during search', () => {
  const items = Object.freeze([
    item('reply end', 1, 0, 42), item('question', 2, 0, 60, 'user'),
    item('bookmark', 3, 0, null), item('reply start', 4, 0, 0), item('thought', 5, 0, 9, 'thinking')
  ]);
  const { click, quotes, changes, search } = mount({ items });
  assert.deepEqual(quotes(), ['thought', 'reply start', 'bookmark', 'question', 'reply end']);
  click('↑ 正序');
  assert.deepEqual(quotes(), items.map(i => i.id));
  click('对话顺序');
  const topDown = ['question', 'thought', 'bookmark', 'reply start', 'reply end'];
  assert.deepEqual(quotes(), topDown);
  click('↓ 倒序');
  assert.deepEqual(quotes(), topDown.toReversed());
  search('reply');
  assert.deepEqual(quotes(), ['reply end', 'reply start']);
  assert.deepEqual(changes, [{ sortDirection: 'asc' }, { sortBy: 'conversation' }, { sortDirection: 'desc' }]);
});

test('saved order respects live positions, stored block indices and separate conversation groups', () => {
  const items = [
    item('answer', 4, 0, 1), item('other', 1, 0, 0, 'agent', 'b'),
    item('thought B', 3, 1, 0, 'thinking'), item('thought A', 2, 0, 50, 'thinking'),
    item('old question', 5, 0, 0, 'user')
  ];
  Object.assign(items[0].anchor.message, { conversationIndex: 2 });
  Object.assign(items[2].anchor.message, { conversationIndex: 2, blockIndex: 1 });
  Object.assign(items[3].anchor.message, { conversationIndex: 2, blockIndex: 0 });
  const { panel, quotes, click, changes } = mount({
    items, settings: { sortBy: 'conversation', sortDirection: 'asc' },
    windows: [{ scopeId: 'local', conversationId: 'a', positions: { 'old question': [3, 0, 0] } }]
  });
  panel.setScopeTab('all');
  assert.deepEqual(quotes(), ['thought A', 'thought B', 'answer', 'old question', 'other']);
  panel.update({ storageMode: 'read-only-future' });
  click('↓ 倒序');
  assert.deepEqual(quotes(), ['old question', 'answer', 'thought B', 'thought A', 'other']);
  click('添加时间');
  click('↑ 正序');
  assert.deepEqual(quotes(), ['other', 'thought A', 'thought B', 'answer', 'old question']);
  assert.deepEqual(changes, []);
});
