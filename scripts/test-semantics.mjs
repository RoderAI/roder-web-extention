import assert from 'node:assert/strict';

// Compare with Playwright in the same document. Keep the fixtures synthetic.
export async function compareOutline(page, call, tabId) {
  await page.evaluate(() => {
    document.body.insertAdjacentHTML(
      'beforeend',
      `
      <article id="results" aria-label="Results">
        <h2>Preferences</h2>
        <button aria-label="Close" disabled></button>
        <input type="checkbox" aria-label="Email" checked>
        <nav aria-label="Actions">
          <button aria-labelledby="save-label"></button>
          <button hidden>Invisible</button>
        </nav>
        <span id="save-label" hidden>Save changes</span>
      </article>
      <textarea id="note" aria-label="Notes">fixture-private-text</textarea>
      <input type="password" value="fixture-private-password">
    `,
    );
  });
  const { tree } = await call('page/domSnapshot', { tabId, selector: '#results' });
  assert.equal(tree, await page.locator('#results').ariaSnapshot());
  console.log('Matched nested Playwright outline', tree);
  const full = await call('page/domSnapshot', { tabId });
  assert.doesNotMatch(full.tree, /fixture-private|Invisible/);
  await call('page/waitFor', { tabId, role: 'button', name: 'Save changes', timeoutMs: 0 });
  await call('page/click', { tabId, role: 'button', name: 'Close' }, false);
  await page.evaluate(() => {
    const large = document.createElement('main');
    large.id = 'large';
    large.innerHTML = '<button>Next</button>'.repeat(200);
    document.body.append(large);
  });
  const large = await call('page/domSnapshot', { tabId, selector: '#large' });
  assert.match(large.tree, /truncated/);
  assert.ok(large.tree.split('\n').length <= 141);
  await page.evaluate(() => document.querySelector('#large').remove());
}
