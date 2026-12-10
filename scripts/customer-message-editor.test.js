const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

require('./test-support/jsdom-env').installDom();
const React = require('react');
const { createRoot } = require('react-dom/client');

const source = fs.readFileSync(path.join(__dirname, 'ui', 'customers-toolbar.js'), 'utf8');
const start = source.indexOf('function RichEditor(');
const end = source.indexOf('// Phones are stored', start);
assert.ok(start >= 0 && end > start, 'RichEditor must be present in the Customers toolbar');

const RichEditor = vm.runInNewContext(`${source.slice(start, end)}\nRichEditor`, {
  h: React.createElement,
  useRef: React.useRef,
  useState: React.useState,
  useEffect: React.useEffect,
  Button: ({ children, onClick }) => React.createElement('button', { type: 'button', onClick }, children),
  Input: () => React.createElement('input'),
  ctx: {},
  message: { error() {} },
  errText: (error) => String(error),
  escapeHtml: (value) => String(value),
  window,
  URL,
});

test('email editor displays templates loaded after it mounts', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const render = async (html) => React.act(async () => {
    root.render(React.createElement(RichEditor, { html, onChange() {}, placeholder: 'Message' }));
  });

  try {
    await render('');
    const editor = host.querySelector('[role="textbox"]');
    assert.ok(editor);
    assert.equal(editor.innerHTML, '');

    await render('<p>Hi {{firstName}} &amp; welcome</p>');
    assert.equal(editor.innerHTML, '<p>Hi {{firstName}} &amp; welcome</p>');

    await render('<p>See you soon, {{fullName}}</p>');
    assert.equal(editor.innerHTML, '<p>See you soon, {{fullName}}</p>');
  } finally {
    await React.act(async () => root.unmount());
    host.remove();
  }
});
