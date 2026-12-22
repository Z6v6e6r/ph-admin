import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
const sdk = fs.readFileSync(new URL('../client-sdk/phab-admin-panel.js', import.meta.url), 'utf8');
function source(name) {
  const start = sdk.indexOf('    function ' + name + '(');
  assert.ok(start >= 0);
  const next = sdk.slice(start + 1).search(/^    (?:async )?function /m);
  return sdk.slice(start, start + next + 1);
}
const helpers = 'var normalizeMessageAttachments = x => x || [], formatAttachmentPreview = () => "Фото";\n';
const methods = helpers + source('normalizeLegacyMessages') + source('buildMessagesSignature');
const api = sdk.slice(sdk.indexOf('      changeMessage: function'), sdk.indexOf('      sendLegacyMessage: function'));
test('legacy history preserves revision and capabilities, signature refreshes on status or rights change', () => {
  const scope = {};
  vm.runInNewContext(methods, scope);
  const [message] = scope.normalizeLegacyMessages([{ id: 'm', revision: 3, canEdit: true, attachments: [{ id: 'a' }] }]);
  assert.equal(message.originalText, '');
  assert.equal(message.canEdit, true);
  assert.equal(message.canDelete, false);
  assert.equal(message.revision, 3);
  const signature = patch => scope.buildMessagesSignature([{ ...message, ...patch }]);
  for (const patch of [{ canEdit: false }, { changeState: 'PENDING' }, { editedAt: 'date' }, { revision: 4 }]) {
    assert.notEqual(signature(), signature(patch));
  }
});
test('action requests bind encoded IDs and revision without forwarding message metadata', () => {
  const call = vm.runInNewContext('({' + api + '})', { request: (...args) => JSON.stringify(args) }).changeMessage;
  const path = '/support/dialogs/a%2Fb/messages/m%3F1';
  assert.deepEqual(JSON.parse(call('a/b', 'm?1', 1, 'new')), [path, 'PATCH', { revision: 1, text: 'new' }]);
  assert.deepEqual(JSON.parse(call('a/b', 'm?1', 2)), [path, 'DELETE', { revision: 2 }]);
});
test('mobile keyboard, cancel, edit, delete, error, locked and unauthorized bubbles', {
  skip: !process.env.LOCAL_PLAYWRIGHT
}, async () => {
  const browser = await createRequire(import.meta.url)(process.env.LOCAL_PLAYWRIGHT).chromium.launch({
    executablePath: process.env.LOCAL_CHROMIUM || undefined
  });
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 720 } });
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    page.on('request', request => errors.push(request.url()));
    page.setDefaultTimeout(3000);
    await page.setContent('<main></main>');
    await page.addStyleTag({ content: sdk.slice(sdk.indexOf('      .phab-admin-message-staff{'), sdk.indexOf('      .phab-admin-skeleton{')) });
    await page.addScriptTag({ content: methods + source('openMessageChange') + source('MessageBubble') + `
      var state = { selectedThreadId: 'dialog' }, changeDialog = null, calls = [], fail = false;
      var api = { ${api} };
      function request(...args) { calls.push(args); if(fail) throw { status: 409 }; }
      function setStatus() {} function clearCustomerThreadCache() {} async function refreshDialogsView() {}
      function handleError() {} function formatRoleLabel() { return ''; } function formatTime() { return ''; }
      function appendRichTextContent(node, value) { node.textContent = value; }
      function render(patch) {
        const [message] = normalizeLegacyMessages([{ id:'m', senderRole:'SUPPORT', revision:3,
          text:'<img onerror=alert(1)>', canEdit:true, canDelete:true, ...patch }]);
        document.querySelector('main').replaceChildren(MessageBubble(message));
      }
      render({});
    ` });
    const click = name => page.getByRole('button', { name, exact: true }).click();
    await click('Редактировать');
    const input = page.getByRole('textbox');
    assert.equal(await input.inputValue(), '<img onerror=alert(1)>');
    await input.fill('   ');
    assert.ok(await page.getByRole('button', { name: 'Сохранить' }).isDisabled());
    await input.fill(' новый текст ');
    await click('Сохранить');
    await click('Удалить');
    await page.keyboard.press('Escape');
    await page.locator('dialog').waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => calls.length), 1);
    await click('Удалить');
    await page.locator('dialog [type=submit]').click();
    await page.locator('dialog').waitFor({ state: 'detached' });
    const path = '/support/dialogs/dialog/messages/m';
    assert.deepEqual(await page.evaluate(() => calls), [[path, 'PATCH', { revision: 3, text: 'новый текст' }],
      [path, 'DELETE', { revision: 3 }]]);
    await page.evaluate(() => { fail = true; });
    await click('Удалить');
    await page.locator('dialog [type=submit]').click();
    assert.match(await page.getByRole('alert').innerText(), /отклонено/);
    await click('Закрыть');
    for (const patch of [{ deletedAt: 'now' }, { senderRole: 'CLIENT' }, { changeState: 'UNKNOWN' },
      { canEdit: false, canDelete: false }]) {
      await page.evaluate(p => render(p), patch);
      assert.equal(await page.locator('main button').count(), 0);
    }
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
