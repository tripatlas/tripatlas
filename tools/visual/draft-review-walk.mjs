import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const browser = await chromium.launch();
try {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 360, height: 800 }]) {
    const page = await browser.newPage({ viewport, locale: 'zh-CN', reducedMotion: 'reduce' });
    await page.clock.setFixedTime(new Date('2031-04-22T00:00:00Z'));
    await page.route('http://fixture/**', async route => {
      const path = new URL(route.request().url()).pathname;
      const body = await readFile(new URL('./dist' + (path === '/' ? '/index.html' : path), import.meta.url));
      await route.fulfill({ body, contentType: path.endsWith('.js') ? 'application/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html' });
    });
    await page.goto('http://fixture/?path=/plans/p1/drafts/draft-visual-1&fixture=draft-review-walk');
    const button = name => page.getByRole('button', { name, exact: true });
    const focused = locator => locator.evaluate(el => el === document.activeElement);
    async function tabTo(locator) {
      await locator.waitFor();
      for (let count = 0; count < 80; count++) {
        if (await focused(locator)) return;
        await page.keyboard.press('Tab');
      }
      throw Error('Tab could not reach ' + locator);
    }
    await tabTo(page.getByTestId('draft-mode-itinerary'));
    await page.keyboard.press('ArrowRight');
    await tabTo(button('逐处审阅'));
    await page.keyboard.press('Enter');
    const range = page.getByRole('combobox', { name: '审阅范围' });
    assert(await focused(range));
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    assert.equal(await range.inputValue(), '9');
    const inspect = button('查看这一天');
    await tabTo(inspect);
    await page.keyboard.press('Enter');
    const back = button('返回第 1 处变化');
    await back.waitFor();
    assert(await focused(back));
    await page.keyboard.press('Enter');
    await inspect.waitFor();
    assert(await focused(inspect));
    const visibleFocus = await inspect.evaluate(el => {
      const box = el.getBoundingClientRect();
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return el.contains(hit) && el.matches(':focus-visible');
    });
    assert(visibleFocus, 'returned focus is clipped or covered');
    const walk = page.locator('.ta-review-walk');
    const overflow = await walk.evaluate(el => Math.max(document.documentElement.scrollWidth - innerWidth, el.scrollWidth - el.clientWidth));
    assert(overflow <= 1, 'overflow ' + overflow);
    await tabTo(button('下一处'));
    await page.keyboard.press('Enter');
    assert.match(await walk.innerText(), /第 2 .*已看 1 处/);
    await page.keyboard.press('Shift+Tab');
    assert(await focused(button('上一处')));
    await page.keyboard.press('Enter');
    assert.match(await walk.innerText(), /第 1 .*已看 1 处/);
    console.log(JSON.stringify({ chromium: browser.version(), viewport, day: 9, overflow, keyboardRoundTrip: 'passed' }));
    await page.close();
  }
} finally {
  await browser.close();
}
