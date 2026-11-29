// Reminders, search history, custom channel groups.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { newContext, open, closeBrowser, DESKTOP, PHONE, BASE, waitPlaying, touchDriver } from './harness.mjs';
import { createRequire } from 'node:module';
const { devices } = createRequire(import.meta.url)('playwright');

after(closeBrowser);

const stamp = (ms) => {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())} +0000`;
};

for (const [devName, device] of [['desktop', DESKTOP], ['phone', PHONE]]) {
  test(`guide: remind me on a future programme → toast → watch now — ${devName}`, async () => {
    const ctx = await newContext({ device });
    const now = Date.now();
    const xml = `<?xml version="1.0"?><tv>
      <channel id="c1"><display-name>News One</display-name></channel>
      <programme channel="c1" start="${stamp(now - 20 * 60e3)}" stop="${stamp(now + 65e3)}"><title>Morning Bulletin</title></programme>
      <programme channel="c1" start="${stamp(now + 65e3)}" stop="${stamp(now + 40 * 60e3)}"><title>The Big Match</title></programme>
    </tv>`;
    await ctx.addInitScript(() => {
      localStorage.setItem('ns:anon:sources.epg', JSON.stringify([{ id: 'epg-1', kind: 'xmltv', title: 'Guide', sub: 'https://epg.test/guide.xml', stat: '' }]));
    });
    await ctx.route((u) => u.pathname === '/api/epg', (r) => r.fulfill({ status: 200, contentType: 'application/xml', body: xml }));
    const { page, problems } = await open(ctx, '/tv/guide');
    const cell = page.locator('button.guide-remind', { hasText: 'The Big Match' });
    await cell.waitFor({ timeout: 15_000 });
    assert.equal(await cell.getAttribute('aria-pressed'), 'false');
    await cell.click();
    assert.equal(await cell.getAttribute('aria-pressed'), 'true');
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('ns:anon:epg.reminders') || '[]'));
    assert.equal(stored.length, 1);
    assert.equal(stored[0].title, 'The Big Match');
    assert.equal(stored[0].ch, '1');
    // Toggle off and on again — tapping again cancels.
    await cell.click();
    assert.equal(await cell.getAttribute('aria-pressed'), 'false');
    await cell.click();
    // The programme starts 65 s after load; reminders fire a minute early.
    const toast = page.locator('.ns-reminder-toast', { hasText: 'The Big Match' });
    await toast.waitFor({ timeout: 20_000 });
    assert.ok((await toast.innerText()).includes('News One'));
    await toast.locator('button.ns-reminder-watch').click();
    await page.waitForURL(/\/tv\/live\?ch=1$/, { timeout: 10_000 });
    // Fired reminders are consumed.
    const left = await page.evaluate(() => JSON.parse(localStorage.getItem('ns:anon:epg.reminders') || '[]'));
    assert.equal(left.length, 0);
    assert.deepEqual(problems, []);
    await ctx.close();
  });
}

test('search history: remembered, reused, removed, cleared, survives reload', async () => {
  const ctx = await newContext();
  let { page, problems } = await open(ctx, '/tv/search');
  assert.equal(await page.locator('.search-history').count(), 0, 'no history on first visit');
  await page.fill('input[type=search]', 'sport');
  await page.press('input[type=search]', 'Enter');
  await page.fill('input[type=search]', 'kids');
  await page.press('input[type=search]', 'Enter');
  await page.fill('input[type=search]', '');
  await page.waitForSelector('.search-history');
  const chips = () => page.$$eval('.search-history span > button:first-child', (b) => b.map((x) => x.textContent));
  assert.deepEqual(await chips(), ['kids', 'sport'], 'newest first');
  await page.close();

  ({ page } = await open(ctx, '/tv/search'));
  assert.deepEqual(await chips(), ['kids', 'sport'], 'kept after reload');
  await page.click('.search-history button:has-text("sport")');
  assert.equal(await page.inputValue('input[type=search]'), 'sport');
  assert.equal(await page.$$eval('a[href*="/tv/live?ch="]', (a) => a.length), 1);
  await page.fill('input[type=search]', '');
  await page.click('button[aria-label="Remove: kids"]');
  assert.deepEqual(await chips(), ['sport']);
  await page.click('.search-history button:has-text("Clear")');
  assert.equal(await page.locator('.search-history').count(), 0);
  assert.deepEqual(problems, []);
  await ctx.close();
});

test('channel groups: create, add channels, filter the live list, rename, delete', async () => {
  const ctx = await newContext({ device: DESKTOP, signedIn: true });
  let { page, problems } = await open(ctx, '/tv/account/groups');
  await page.fill('input[placeholder^="Group name"]', 'Family');
  await page.click('button:has-text("Create")');
  // Duplicate names are refused.
  await page.fill('input[placeholder^="Group name"]', 'family');
  await page.click('button:has-text("Create")');
  await page.waitForSelector('text=Enter a name that is not already used.');
  await page.fill('input[placeholder^="Group name"]', '');
  // The new group opens its channel picker.
  await page.fill('input[placeholder="Search channels to add"]', 'kids');
  await page.click('button[aria-pressed]:has-text("Kids Fun")');
  await page.fill('input[placeholder="Search channels to add"]', 'music');
  await page.click('button[aria-pressed]:has-text("Music Live")');
  await page.waitForSelector('.ac-card-title:has-text("Family · 2")');
  await page.close();

  ({ page } = await open(ctx, '/tv/live'));
  const rows = () => page.$$eval('.rail-row .rail-name', (n) => n.map((x) => x.textContent));
  assert.equal((await rows()).length, 5);
  await page.click('.rail-group:has-text("Family")');
  assert.deepEqual(await rows(), ['Kids Fun', 'Music Live']);
  // Tapping a filtered row plays the right channel.
  await page.click('.rail-row:has-text("Music Live")');
  await page.waitForFunction(() => document.body.innerText.includes('Music Live'));
  await page.goto(BASE + '/tv/live');
  await page.waitForSelector('.rail-row');
  await page.click('.rail-group:has-text("All")');
  assert.equal((await rows()).length, 5);
  await page.close();

  ({ page } = await open(ctx, '/tv/account/groups'));
  await page.click('button:has-text("Rename")');
  await page.fill('input[aria-label="Rename"]', 'Kids corner');
  await page.click('button:has-text("Save")');
  await page.waitForSelector('.ac-card-title:has-text("Kids corner · 2")');
  await page.click('button:has-text("Delete")');
  await page.click('button:has-text("Tap again to confirm")');
  await page.waitForSelector('text=No groups yet.');
  assert.deepEqual(problems, []);
  await ctx.close();
});

test('legal pages: Hebrew translation, RTL, language switch, no dynamic "last updated" date', async () => {
  const ctx = await newContext({ locale: 'he' });
  for (const [route, he, en] of [['/legal/privacy', 'מדיניות פרטיות', 'Privacy policy'], ['/legal/terms', 'תנאי שימוש', 'Terms of service']]) {
    const { page, problems } = await open(ctx, route, { settle: 600 });
    assert.equal(await page.textContent('h1'), he);
    assert.equal(await page.getAttribute('main', 'dir'), 'rtl');
    assert.ok((await page.textContent('main')).includes('הנוסח האנגלי הוא הקובע'), 'prevailing-language notice');
    assert.ok((await page.textContent('main')).includes('16 בנובמבר 2026'));
    await page.click('button:has-text("English")');
    assert.equal(await page.textContent('h1'), en);
    assert.equal(await page.getAttribute('main', 'dir'), 'ltr');
    await page.click('button:has-text("עברית")');
    assert.deepEqual(problems, []);
    await page.close();
  }
  await ctx.close();
});

test('stretch: landscape phone, remembered across channels', async () => {
  const ctx = await newContext({ device: { ...devices['Pixel 7 landscape'] } });
  let { page, problems } = await open(ctx, '/tv/live?ch=2', { settle: 300 });
  assert.ok(await waitPlaying(page) >= 0);
  const { width: W, height: H } = page.viewportSize();
  const fitOf = (p) => p.evaluate(() => getComputedStyle(document.querySelector('.live-player-overlay .player-surface video')).objectFit);
  const t = await touchDriver(ctx, page);
  await t.pinch(W / 2, H / 2, 60, 90);
  assert.equal(await fitOf(page), 'fill');
  await page.close();
  ({ page } = await open(ctx, '/tv/live?ch=3', { settle: 300 }));
  assert.ok(await waitPlaying(page) >= 0);
  await page.waitForTimeout(400);
  assert.equal(await fitOf(page), 'fill', 'stretch is remembered across channels');
  assert.equal(await page.locator('.live-zoom-badge').count(), 0);
  assert.deepEqual(problems, []);
  await ctx.close();
});

test('playlist sync: a new M3U link survives reloads, refused uploads and an outdated device', async () => {
  const { mergeIncoming } = await import('../src/lib/settingsMerge.ts');
  const ctx = await newContext({ signedIn: true });
  const OLD = JSON.stringify([{ id: 'live-x', kind: 'm3u', title: 'Test list', sub: 'https://streams.test/list.m3u', stat: '' }]);
  let server = { 'sources.live': OLD, __meta: { 'sources.live': 1000 } };
  let refuse = true;                              // e.g. the account's PUTs are refused (402)
  await ctx.route('**/api/settings', async (r) => {
    const req = r.request();
    if (req.method() === 'GET') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ settings: server }) });
    if (refuse) return r.fulfill({ status: 402, contentType: 'application/json', body: '{"error":"trial_expired"}' });
    server = mergeIncoming(server, JSON.parse(req.postData() || '{}'));
    return r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });

  let { page } = await open(ctx, '/tv/account/sources');
  await page.fill('input[placeholder^="https://your-provider"]', 'https://streams.test/second.m3u');
  await page.fill('input[placeholder="e.g. My provider"]', 'Second list');
  await page.click('button:has-text("Add playlist")');
  await page.waitForTimeout(2000);
  await page.close();

  const searchText = async () => {
    const { page: p } = await open(ctx, '/tv/search');
    const text = await p.evaluate(() => document.body.innerText);
    await p.close();
    return text;
  };
  let text = await searchText();
  assert.ok(text.includes('Planet Doc'), 'new playlist kept after reload even though the server still has the old one');
  assert.ok(!text.includes('News One'), 'old playlist channels must not come back');

  // Uploads work again → the server catches up on the next change / visit.
  refuse = false;
  ({ page } = await open(ctx, '/tv/account/sources', { settle: 2500 }));
  await page.close();
  assert.match(String(server['sources.live']), /second\.m3u/, 'server now holds the new playlist');

  // A TV that still has the old playlist uploads its copy (older timestamp).
  server = mergeIncoming(server, { 'sources.live': OLD, __meta: { 'sources.live': 1500 } });
  assert.match(String(server['sources.live']), /second\.m3u/, 'outdated device cannot overwrite it');
  text = await searchText();
  assert.ok(text.includes('Planet Doc') && !text.includes('News One'));
  await ctx.close();
});

test('swipe gestures: left half = brightness, right half = volume; zoomed picture still pans', async () => {
  const ctx = await newContext();                          // phone, portrait
  const { page, problems } = await open(ctx, '/tv/live?ch=2', { settle: 300 });
  assert.ok(await waitPlaying(page) >= 0);
  const t = await touchDriver(ctx, page);
  const { width: W, height: H } = page.viewportSize();
  const swipe = async (x, y0, y1, steps = 12) => {
    await t.touch('touchStart', [[x, y0]]);
    for (let i = 1; i <= steps; i++) { await t.touch('touchMove', [[x, y0 + (y1 - y0) * i / steps]]); await page.waitForTimeout(16); }
    return async () => { await t.touch('touchEnd', []); await page.waitForTimeout(300); };
  };
  const state = () => page.evaluate(() => {
    const v = document.querySelector('.live-player-overlay .player-surface video');
    const d = document.querySelector('.live-dim');
    return { volume: v.volume, muted: v.muted, paused: v.paused, dim: d ? Number(getComputedStyle(d).opacity) : 0,
      hud: document.querySelector('.live-level')?.className || null, pct: document.querySelector('.live-level-pct')?.textContent };
  });

  // Right half, swipe down → volume down, HUD on the right while the finger is down.
  let end = await swipe(W * 0.8, H * 0.35, H * 0.35 + H * 0.35);
  let s = await state();
  assert.match(s.hud || '', /live-level-volume/);
  assert.ok(s.volume < 0.6, `volume should drop, got ${s.volume}`);
  await end();
  assert.equal(s.paused, false, 'a swipe must not pause playback');
  const vol = (await state()).volume;
  // Swipe up → volume back up.
  end = await swipe(W * 0.8, H * 0.7, H * 0.4); await end();
  assert.ok((await state()).volume > vol, 'swipe up raises volume');

  // Left half, swipe down → darker.
  end = await swipe(W * 0.2, H * 0.3, H * 0.6);
  s = await state();
  assert.match(s.hud || '', /live-level-brightness/);
  assert.ok(s.dim > 0.2, `picture should dim, got ${s.dim}`);
  await end();
  await page.waitForTimeout(800);
  assert.equal((await state()).hud, null, 'indicator hides after the swipe');
  assert.equal((await state()).paused, false);

  // Swipes also work while stretched.
  await t.doubleTap(W / 2, H / 2);
  const before = (await state()).volume;
  end = await swipe(W * 0.8, H * 0.6, H * 0.4); await end();
  assert.ok((await state()).volume > before || before === 1, 'volume swipe works when stretched');

  // Leaving the player restores brightness.
  await page.click('.live-close');
  await page.waitForTimeout(300);
  assert.equal(await page.locator('.live-dim').count(), 0);
  assert.deepEqual(problems, []);
  await ctx.close();
});

test('rotation: never starts a channel on its own; rotate-opened player closes on rotating back', async () => {
  const ctx = await newContext();                                  // phone, portrait
  const rotator = async (page) => {
    const cdp = await ctx.newCDPSession(page);
    return async (land) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: land ? 915 : 412, height: land ? 412 : 915, deviceScaleFactor: 1, mobile: true,
        screenOrientation: { type: land ? 'landscapePrimary' : 'portraitPrimary', angle: land ? 90 : 0 },
      });
      await page.waitForTimeout(700);
    };
  };
  const watching = (page) => page.evaluate(() => !!document.querySelector('.live-player-overlay'));

  // A) Channel list, nothing chosen → rotating does nothing.
  let { page, problems } = await open(ctx, '/tv/live', { settle: 600 });
  let rotate = await rotator(page);
  await rotate(true);
  assert.equal(await watching(page), false, 'rotating the channel list must not start a channel');
  await rotate(false);
  assert.equal(await watching(page), false);
  await page.close();

  // B) A search result opened in the preview → rotate opens it, rotate back returns to the list, and again.
  ({ page } = await open(ctx, '/tv/live?ch=2&preview=1', { settle: 600 }));
  rotate = await rotator(page);
  assert.equal(await watching(page), false);
  await rotate(true);
  assert.equal(await watching(page), true, 'sideways opens the chosen channel');
  await rotate(false);
  assert.equal(await watching(page), false, 'back to portrait returns to the list');
  await rotate(true);
  assert.equal(await watching(page), true, 'sideways again reopens it');
  await page.close();

  // C) Opened by a tap → stays open through rotations; after × rotating does nothing.
  ({ page } = await open(ctx, '/tv/live?ch=3', { settle: 600 }));
  rotate = await rotator(page);
  assert.equal(await watching(page), true, 'deep link without preview plays');
  await rotate(true);
  await rotate(false);
  assert.equal(await watching(page), true, 'a tapped channel is not closed by rotating');
  await page.click('.live-close');
  await page.waitForTimeout(400);
  await rotate(true);
  assert.equal(await watching(page), false, 'after × the player does not reopen by itself');
  assert.deepEqual(problems, []);
  await ctx.close();
});
