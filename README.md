# site-recorder

Crawls a website, takes a full-page screenshot of every page, clicks every interactive
element (including nested menus) while recording a video, and bundles it all into one ZIP
with an `index.html` gallery and a `manifest.json`.

## Run on GitHub (works from your phone)
1. **Actions** tab → **Record website** → **Run workflow**
2. Fill in the URL (and optionally the limits) → **Run workflow**
3. When it finishes, open the run and download `recording.zip` from the bottom of the page.

## Run locally
```bash
npm install
npm run setup          # downloads Chromium once
node site-recorder.mjs https://example.com --max-pages 10 --headed
```

### Browser download failing? Use Edge or Chrome you already have
```bash
npm run setup:edge     # small download: just the video helper (ffmpeg)
node site-recorder.mjs https://example.com --channel msedge
```
Use `--channel chrome` for Google Chrome. If even ffmpeg won't download, the script still runs and
keeps all screenshots, it just skips the videos.

## Options
| Flag | Default | What it does |
|---|---|---|
| `--max-pages` | 50 | Pages to crawl |
| `--max-interactions` | 60 | Clicks per page (nested included) |
| `--nest-depth` | 2 | Levels of menus to follow (0 = top level only) |
| `--max-depth` | 5 | Link depth from the start URL |
| `--channel` | — | `msedge` or `chrome`: use an installed browser instead of downloading Chromium |
| `--concurrency` | 4 | Clicks recorded in parallel per page. Use 1 for small or fragile sites |
| `--settle` | 1500 | ms to wait after each click |
| `--viewport` | 1440x900 | Browser size |
| `--time-limit` | off | Minutes before stopping gracefully (still zips) |
| `--auth` | — | Playwright storageState file for logged-in pages |
| `--unsafe` | off | Allow form submits and delete/pay/logout-style buttons |
| `--headed` | off | Show the browser |

**Safe mode (default)** blocks every request that could change data (POST/PUT/PATCH/DELETE)
and skips buttons that look destructive. Only use `--unsafe` on a test account or staging site.
