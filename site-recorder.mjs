#!/usr/bin/env node
/**
 * site-recorder.mjs
 * Crawls a website (same origin only), takes a full-page screenshot of every page,
 * clicks every interactive element on each page while recording a video of it,
 * and bundles everything (plus an index.html report and manifest.json) into one ZIP.
 *
 * Usage:
 *   node site-recorder.mjs <url> [options]
 *
 * Options:
 *   --out <dir>              Output folder (default: ./recording-<host>-<timestamp>)
 *   --max-pages <n>          Max pages to crawl (default: 50)
 *   --max-interactions <n>   Max interactions per page, nested ones included (default: 60)
 *   --max-depth <n>          Max link depth from the start URL (default: 5)
 *   --nest-depth <n>         How many levels deep to follow things that appear after a click,
 *                            e.g. menu > submenu > item. 0 = top level only (default: 2)
 *   --settle <ms>            Wait after each click before capturing (default: 1500)
 *   --viewport <WxH>         Browser size (default: 1440x900)
 *   --auth <file>            Playwright storageState JSON, to crawl logged-in pages
 *   --unsafe                 Allow POST/PUT/PATCH/DELETE requests and "dangerous" buttons
 *   --headed                 Show the browser while it works
 *   --channel <name>         Use a browser you already have instead of Playwright's Chromium:
 *                            msedge (Microsoft Edge) or chrome (Google Chrome). Needs only:
 *                            npx playwright install ffmpeg   (small; for videos)
 *   --concurrency <n>        Clicks recorded in parallel per page (default: 4). Use 1 for small/fragile sites
 *   --time-limit <min>       Stop gracefully after this many minutes and still build the ZIP
 *
 * Safe mode (default): non-GET requests are blocked and buttons whose label looks
 * destructive (delete, logout, pay, submit...) are skipped. Use --unsafe only on a
 * site/account you can afford to have modified.
 */
import { chromium } from 'playwright';
import { ZipArchive } from 'archiver';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

// ---------- CLI ----------
const argv = process.argv.slice(2);
if (!argv[0] || argv[0].startsWith('--')) {
  console.error('Usage: node site-recorder.mjs <url> [--max-pages 50] [--max-interactions 40] [--unsafe] ...');
  process.exit(1);
}
const flag = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return def;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const START_URL = new URL(argv[0]).href;
const ORIGIN = new URL(START_URL).origin;
const [VW, VH] = String(flag('viewport', '1440x900')).split('x').map(Number);
const OPTS = {
  maxPages: Number(flag('max-pages', 50)),
  maxInteractions: Number(flag('max-interactions', 60)),
  maxDepth: Number(flag('max-depth', 5)),
  nestDepth: Number(flag('nest-depth', 2)),
  settle: Number(flag('settle', 1500)),
  auth: flag('auth', null),
  unsafe: Boolean(flag('unsafe', false)),
  headed: Boolean(flag('headed', false)),
  timeLimit: Number(flag('time-limit', 0)),
  concurrency: Number(flag('concurrency', 4)),
  channel: flag('channel', null),
};
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const OUT = path.resolve(flag('out', `recording-${new URL(START_URL).hostname}-${stamp}`));

// Elements we treat as "interactions". Normal <a href> links are crawled instead of clicked.
const INTERACTIVE = [
  'button', 'summary', 'select', '[role="button"]', '[role="tab"]', '[role="menuitem"]',
  '[role="switch"]', '[role="checkbox"]', '[role="radio"]', '[role="option"]', '[role="link"]',
  '[aria-expanded]', '[aria-haspopup]', '[onclick]', '[tabindex]:not([tabindex="-1"])',
  'a[href^="#"]', 'a[href^="javascript:"]', 'a:not([href])',
  'input[type="checkbox"]', 'input[type="radio"]', 'input[type="button"]', 'input[type="submit"]',
  'label[for]',
].join(',');

const DANGER = /\b(delete|remove|destroy|erase|log ?out|sign ?out|unsubscribe|deactivate|cancel (my )?(account|subscription)|pay|purchase|buy|checkout|place order|confirm order|submit|send|publish|transfer|withdraw|reset)\b/i;
const SKIP_EXT = /\.(pdf|zip|rar|7z|gz|dmg|exe|msi|apk|jpe?g|png|gif|webp|svg|ico|mp4|webm|mov|mp3|wav|csv|xlsx?|docx?|pptx?)$/i;

// ---------- helpers ----------
const log = (...a) => console.log(`[${new Date().toLocaleTimeString()}]`, ...a);
const slug = (s, n = 50) => (s || 'item').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, n) || 'item';
const pad = (n, w = 3) => String(n).padStart(w, '0');

function normalize(href, base) {
  try {
    const u = new URL(href, base);
    if (u.origin !== ORIGIN || !/^https?:$/.test(u.protocol)) return null;
    if (SKIP_EXT.test(u.pathname)) return null;
    u.hash = '';
    if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, '');
    return u.href;
  } catch { return null; }
}

async function settle(page, ms = OPTS.settle) {
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(ms);
}

// Scroll to the bottom so lazy-loaded images/sections render before the full-page shot.
async function autoScroll(page) {
  await page.evaluate(async () => {
    await new Promise((resolve) => {
      let y = 0; const step = 600;
      const t = setInterval(() => {
        window.scrollBy(0, step); y += step;
        if (y >= document.body.scrollHeight || y > 40000) { clearInterval(t); window.scrollTo(0, 0); resolve(); }
      }, 100);
    });
  }).catch(() => {});
  await page.waitForTimeout(500);
}

let videoDisabled = false;
// Opens a fresh browser session + tab. With video, falls back to no video if ffmpeg is missing.
async function openPage(browser, video) {
  const base = {
    viewport: { width: VW, height: VH },
    storageState: OPTS.auth || undefined,
    acceptDownloads: false,
  };
  let ctx, page;
  if (video && !videoDisabled) {
    try {
      ctx = await browser.newContext({ ...base, recordVideo: { dir: video, size: { width: VW, height: VH } } });
      page = await ctx.newPage(); // the ffmpeg check happens here
    } catch (e) {
      await ctx?.close().catch(() => {});
      ctx = page = undefined;
      if (!videoDisabled) {
        videoDisabled = true;
        log('⚠ Video recording unavailable, continuing with screenshots only.');
        log('  Fix: run  npx playwright install ffmpeg  then re-run.');
      }
    }
  }
  if (!ctx) { ctx = await browser.newContext(base); page = await ctx.newPage(); }
  if (!OPTS.unsafe) {
    // Block anything that could change data on the server.
    await ctx.route('**/*', (route) => {
      const m = route.request().method();
      return ['GET', 'HEAD', 'OPTIONS'].includes(m) ? route.continue() : route.abort('blockedbyclient');
    });
  }
  const onDialog = (p) => p.on('dialog', (d) => d.dismiss().catch(() => {}));
  onDialog(page);
  ctx.on('page', onDialog);
  return { ctx, page };
}

// Find visible interactive elements; returns descriptors with their nth index for re-locating after reload.
// mark: tag everything found as "already seen". onlyNew: return only elements that weren't tagged,
// i.e. things that appeared after a click (menu items, modal buttons, revealed panels).
async function findInteractions(page, { mark = false, onlyNew = false } = {}) {
  return page.evaluate(({ SEL, mark, onlyNew }) => {
    const all = [...document.querySelectorAll(SEL)];
    const out = [];
    all.forEach((el, i) => {
      if (el.closest('[aria-hidden="true"]') || el.disabled) return;
      if (onlyNew && el.hasAttribute('data-sr-seen')) return;
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      if (r.width < 2 || r.height < 2 || st.visibility === 'hidden' || st.display === 'none' || st.pointerEvents === 'none') return;
      // Skip elements nested inside another candidate (avoid clicking the same thing twice).
      if (el.parentElement && el.parentElement.closest(SEL) && !['SELECT', 'INPUT'].includes(el.tagName)) return;
      const label = (el.getAttribute('aria-label') || el.innerText || el.value || el.title || el.getAttribute('alt') || '').trim().replace(/\s+/g, ' ').slice(0, 80);
      out.push({ index: i, tag: el.tagName.toLowerCase(), role: el.getAttribute('role'), label });
      if (mark) el.setAttribute('data-sr-seen', '');
    });
    return out;
  }, { SEL: INTERACTIVE, mark, onlyNew });
}

// Click (or pick the 2nd option of a <select>) the nth interactive element.
async function act(page, step) {
  const el = page.locator(INTERACTIVE).nth(step.index);
  await el.scrollIntoViewIfNeeded({ timeout: 5000 });
  if (step.tag === 'select') {
    const opts = await el.locator('option').evaluateAll((os) => os.map((o) => o.value));
    if (opts[1] !== undefined) await el.selectOption(opts[1], { timeout: 5000 });
  } else {
    await el.click({ timeout: 5000 });
  }
  return el;
}

// ---------- main ----------
let stopRequested = false;
process.on('SIGINT', () => {
  if (stopRequested) process.exit(1);
  stopRequested = true;
  log('Stopping after current step… (Ctrl+C again to force quit)');
});

async function main() {
  await fsp.mkdir(OUT, { recursive: true });
  if (OPTS.timeLimit > 0) {
    setTimeout(() => { stopRequested = true; log(`Time limit (${OPTS.timeLimit} min) reached — wrapping up.`); }, OPTS.timeLimit * 60000).unref();
  }
  log(`Start: ${START_URL}`);
  log(`Output: ${OUT}  | safe mode: ${!OPTS.unsafe} | concurrency: ${OPTS.concurrency}`);

  let browser;
  try {
    browser = await chromium.launch({ headless: !OPTS.headed, channel: OPTS.channel || undefined });
  } catch (e) {
    console.error(`\nCouldn't start the browser${OPTS.channel ? ` (${OPTS.channel})` : ''}.`);
    console.error(OPTS.channel
      ? `Is ${OPTS.channel === 'msedge' ? 'Microsoft Edge' : 'Google Chrome'} installed? Or drop --channel and run "npm run setup".`
      : 'Run "npm run setup" to download Chromium, or use --channel msedge (Edge) / --channel chrome (Google Chrome) to use a browser you already have.');
    console.error(`Details: ${String(e.message || e).split('\n')[0]}\n`);
    process.exit(1);
  }
  const queue = [{ url: normalize(START_URL, START_URL), depth: 0 }];
  const seen = new Set([queue[0].url]);
  const manifest = { startUrl: START_URL, startedAt: new Date().toISOString(), options: OPTS, pages: [] };
  const enqueue = (href, base, depth) => {
    const u = normalize(href, base);
    if (u && !seen.has(u) && depth <= OPTS.maxDepth) { seen.add(u); queue.push({ url: u, depth }); }
  };

  let pageNo = 0;
  while (queue.length && pageNo < OPTS.maxPages && !stopRequested) {
    const { url, depth } = queue.shift();
    pageNo++;
    const dirName = `${pad(pageNo)}-${slug(new URL(url).pathname === '/' ? 'home' : new URL(url).pathname)}`;
    const pageDir = path.join(OUT, 'pages', dirName);
    await fsp.mkdir(path.join(pageDir, 'interactions'), { recursive: true });
    const entry = { url, depth, dir: `pages/${dirName}`, title: '', screenshot: null, interactions: [], skipped: [], error: null };
    manifest.pages.push(entry);
    log(`Page ${pageNo}: ${url}`);

    // 1) Full-page screenshot + link discovery
    let candidates = [];
    const { ctx, page } = await openPage(browser);
    try {
      const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      entry.status = res?.status() ?? null;
      await settle(page, 800);
      // Follow redirects: if we landed elsewhere, record it
      const finalUrl = normalize(page.url(), url);
      if (finalUrl && finalUrl !== url) { entry.redirectedTo = page.url(); seen.add(finalUrl); }
      entry.title = await page.title();
      await autoScroll(page);
      await page.screenshot({ path: path.join(pageDir, 'page.png'), fullPage: true });
      entry.screenshot = `${entry.dir}/page.png`;
      const hrefs = await page.$$eval('a[href]', (as) => as.map((a) => a.getAttribute('href')));
      hrefs.forEach((h) => enqueue(h, page.url(), depth + 1));
      candidates = await findInteractions(page);
    } catch (e) {
      entry.error = String(e.message || e).split('\n')[0];
      log(`  ✗ ${entry.error}`);
    } finally { await ctx.close(); }

    // 2) Interactions. Each one is a "path" of clicks, e.g. [Menu] or [Menu, Products, Pricing].
    //    Every path is replayed from a fresh page load so earlier clicks can't leave a mess behind.
    //    After the last click, anything that *newly appeared* becomes a child path (nested menus etc.).
    const paths = [];
    const addCandidates = (list, parent) => {
      for (const c of list) {
        if (!OPTS.unsafe && DANGER.test(c.label)) { entry.skipped.push({ ...c, trail: [...parent.map((p) => p.label), c.label].join(' › '), reason: 'looks destructive (safe mode)' }); continue; }
        paths.push([...parent, c]);
      }
    };
    addCandidates(candidates, []);
    if (candidates.length) log(`  ${candidates.length} interactive elements on load`);

    // Worker pool: --concurrency browser tabs pull click-paths from the shared list.
    // A worker that finds the list empty waits while others are still running, because
    // they may reveal nested items that get added to the list.
    let n = 0;
    let active = 0;
    const worker = async () => {
      while (!stopRequested) {
        if (!paths.length) {
          if (active === 0) return;
          await new Promise((r) => setTimeout(r, 200));
          continue;
        }
        if (n >= OPTS.maxInteractions) return;
        const steps = paths.shift();
        const c = steps.at(-1);
        const level = steps.length - 1;
        const trail = steps.map((s) => s.label || s.tag).join(' › ');
        n++;
        const myN = n;
        active++;
        try {
          const base = `${pad(myN)}-L${level}-${c.tag}-${slug(c.label, 30)}`;
          const vidTmp = path.join(pageDir, 'interactions', '.tmp');
          const rec = { ...c, level, trail, name: base, before: null, after: null, video: null, result: null, revealed: 0 };
          const { ctx: ictx, page } = await openPage(browser, vidTmp);
          try {
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
            await settle(page, 600);
            // Replay the parent clicks (open the menu, etc.)
            for (const parent of steps.slice(0, -1)) {
              await findInteractions(page, { mark: true }); // keep the DOM state identical to discovery time
              await act(page, parent);
              await settle(page, Math.min(OPTS.settle, 800));
            }
            await findInteractions(page, { mark: true }); // remember what's visible before the final click
            const el = page.locator(INTERACTIVE).nth(c.index);
            await el.scrollIntoViewIfNeeded({ timeout: 5000 });
            // Highlight the target so the video shows what's being clicked.
            await el.evaluate((node) => { node.style.outline = '3px solid #ff2d55'; node.style.outlineOffset = '2px'; }).catch(() => {});
            await page.waitForTimeout(500);
            await page.screenshot({ path: path.join(pageDir, 'interactions', `${base}-before.png`) });
            rec.before = `${entry.dir}/interactions/${base}-before.png`;
            await el.evaluate((node) => { node.style.outline = ''; node.style.outlineOffset = ''; }).catch(() => {});

            const popupP = ictx.waitForEvent('page', { timeout: 3000 }).catch(() => null);
            await act(page, c);
            await settle(page);
            const popup = await popupP;
            if (popup) { rec.openedPopup = popup.url(); enqueue(popup.url(), url, depth + 1); await popup.close().catch(() => {}); }

            await page.screenshot({ path: path.join(pageDir, 'interactions', `${base}-after.png`), fullPage: true });
            rec.after = `${entry.dir}/interactions/${base}-after.png`;
            if (page.url().startsWith('chrome-error://')) {
              rec.result = 'blocked';
              rec.error = 'tried to send data to the server (blocked in safe mode)';
            } else {
              const now = normalize(page.url(), url);
              if (page.url() !== url && now !== url) {
                rec.navigatedTo = page.url(); enqueue(page.url(), url, depth + 1);
              } else if (level < OPTS.nestDepth) {
                const revealed = await findInteractions(page, { onlyNew: true });
                rec.revealed = revealed.length;
                addCandidates(revealed, steps);
              } else {
                const revealed = await findInteractions(page, { onlyNew: true });
                revealed.forEach((r) => entry.skipped.push({ ...r, trail: `${trail} › ${r.label}`, reason: 'deeper than --nest-depth' }));
                if (revealed.length) rec.error = `${revealed.length} deeper item(s) not explored; raise --nest-depth`;
              }
              rec.result = 'ok';
            }
          } catch (e) {
            rec.result = 'failed';
            rec.error = String(e.message || e).split('\n')[0];
          }
          const video = page.video();
          await ictx.close();
          if (video) {
            const target = path.join(pageDir, 'interactions', `${base}.webm`);
            await video.saveAs(target).catch(() => {});
            await video.delete().catch(() => {});
            if (fs.existsSync(target)) rec.video = `${entry.dir}/interactions/${base}.webm`;
          }
          entry.interactions.push(rec);
          log(`   ${'  '.repeat(level)}${{ ok: '✓', blocked: '⊘' }[rec.result] || '✗'} ${trail}${rec.revealed ? ` (+${rec.revealed} revealed)` : ''}${rec.navigatedTo ? ` → ${rec.navigatedTo}` : ''}${rec.error ? ` (${rec.error})` : ''}`);
        } finally {
          active--;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, OPTS.concurrency) }, worker));
    paths.forEach((p) => entry.skipped.push({ ...p.at(-1), trail: p.map((s) => s.label).join(' › '), reason: stopRequested ? 'run stopped early' : 'over --max-interactions' }));
    entry.interactions.sort((a, b) => a.name.localeCompare(b.name));
    await fsp.rm(path.join(pageDir, 'interactions', '.tmp'), { recursive: true, force: true });
  }

  await browser.close();
  manifest.finishedAt = new Date().toISOString();
  manifest.unvisited = queue.map((q) => q.url);
  await fsp.writeFile(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2));
  await fsp.writeFile(path.join(OUT, 'index.html'), report(manifest));

  const zipPath = `${OUT}.zip`;
  await zipDir(OUT, zipPath);
  const total = manifest.pages.reduce((s, p) => s + p.interactions.length, 0);
  log(`Done: ${manifest.pages.length} pages, ${total} interactions recorded, ${manifest.unvisited.length} pages left unvisited.`);
  log(`ZIP: ${zipPath}`);
}

function zipDir(dir, zipPath) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(zipPath);
    const zip = new ZipArchive({ zlib: { level: 6 } });
    out.on('close', resolve);
    zip.on('error', reject);
    zip.pipe(out);
    zip.directory(dir, path.basename(dir));
    zip.finalize();
  });
}

function report(m) {
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  const pages = m.pages.map((p) => `
  <section>
    <h2>${esc(p.title || p.url)}</h2>
    <p><a href="${esc(p.url)}">${esc(p.url)}</a>${p.error ? ` — <b class="err">${esc(p.error)}</b>` : ''}</p>
    ${p.screenshot ? `<a href="${esc(p.screenshot)}"><img class="shot" src="${esc(p.screenshot)}" loading="lazy"></a>` : ''}
    <div class="grid">${p.interactions.map((i) => `
      <figure>
        ${i.video ? `<video src="${esc(i.video)}" controls preload="none" poster="${esc(i.before || '')}"></video>` : ''}
        <figcaption>${i.level ? '↳ ' : ''}<b>${esc(i.tag)}</b> “${esc(i.trail || i.label)}” — ${i.result === 'ok' ? 'ok' : `<span class="err">${esc(i.error)}</span>`}
        ${i.navigatedTo ? `<br>→ ${esc(i.navigatedTo)}` : ''}
        ${i.after ? `<br><a href="${esc(i.after)}">after screenshot</a>` : ''}</figcaption>
      </figure>`).join('')}</div>
    ${p.skipped.length ? `<details><summary>${p.skipped.length} skipped</summary><ul>${p.skipped.map((s) => `<li>${esc(s.tag)} “${esc(s.trail || s.label)}” — ${esc(s.reason)}</li>`).join('')}</ul></details>` : ''}
  </section>`).join('');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Site recording – ${esc(m.startUrl)}</title>
<style>body{font:14px system-ui,sans-serif;margin:2rem;color:#222}section{border-top:1px solid #ddd;padding:1rem 0}
.shot{max-width:320px;border:1px solid #ccc}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:1rem}
video{width:100%;background:#000}figure{margin:0}.err{color:#c00}</style></head><body>
<h1>Site recording</h1><p>${esc(m.startUrl)} · ${esc(m.startedAt)} → ${esc(m.finishedAt)} · safe mode: ${!m.options.unsafe}</p>
${pages}</body></html>`;
}

main().catch((e) => { console.error(e); process.exit(1); });
