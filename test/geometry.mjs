/* Runs test/geometry.html in real headless Chrome and reports the result.
 *
 * Why this exists: jsdom returns zero-sized DOMRects, so underline POSITIONING
 * — the whole point of the overlay — is invisible to the unit tests. Real
 * Chrome is the only honest judge of it. --dump-dom prints the DOM after the
 * scripts have run, so the page asserts and we read its verdict.
 *
 *   node test/geometry.mjs            # auto-detect Chrome, then Edge
 *   node test/geometry.mjs --browser "C:\\path\\to\\chrome.exe"
 *
 * Skips (exit 0) rather than fails when no Chromium browser is installed, so
 * the suite still runs on a machine without one.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.join(HERE, 'geometry.html');

const CANDIDATES = [
  path.join(process.env['ProgramFiles'] || '', 'Google/Chrome/Application/chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] || '', 'Google/Chrome/Application/chrome.exe'),
  path.join(process.env['LOCALAPPDATA'] || '', 'Google/Chrome/Application/chrome.exe'),
  path.join(process.env['ProgramFiles'] || '', 'Microsoft/Edge/Application/msedge.exe'),
  path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft/Edge/Application/msedge.exe'),
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

function findBrowser() {
  const flagIndex = process.argv.indexOf('--browser');
  if (flagIndex !== -1 && process.argv[flagIndex + 1]) return process.argv[flagIndex + 1];
  return CANDIDATES.find((p) => p && fs.existsSync(p)) || null;
}

const browser = findBrowser();
if (!browser) {
  console.log('SKIP  no Chrome or Edge found — underline geometry is unverified here.');
  console.log('      Install Chrome, or pass --browser <path>, to check it.');
  process.exit(0);
}

// A throwaway profile: never touch the user's real browser data.
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-geom-'));

let dom = '';
try {
  dom = execFileSync(browser, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    '--window-size=1200,900',
    '--user-data-dir=' + profile,
    '--virtual-time-budget=30000',
    '--dump-dom',
    'file:///' + PAGE.replace(/\\/g, '/'),
  ], { encoding: 'utf8', timeout: 90_000, stdio: ['ignore', 'pipe', 'pipe'] });
} catch (e) {
  console.log('FAIL  could not run ' + browser);
  console.log(String(e.stderr || e.message).split('\n').slice(0, 8).join('\n'));
  process.exit(1);
} finally {
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
}

const match = dom.match(/<pre id="out">([\s\S]*?)<\/pre>/);
if (match && !match[1].trim()) {
  console.log('FAIL  the page loaded but never ran its checks (virtual time ran out?).');
  process.exit(1);
}
if (!match) {
  console.log('FAIL  the page produced no results block — it probably failed to load its scripts.');
  console.log(dom.slice(0, 1200));
  process.exit(1);
}

const report = match[1]
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
console.log(`(real browser: ${path.basename(browser)})`);
console.log(report.split('\n').map((l) => (l.trim() ? '  ' + l : l)).join('\n'));

const result = report.match(/RESULT (\d+) passed, (\d+) failed/);
if (!result) {
  console.log('FAIL  the page threw before finishing.');
  process.exit(1);
}
process.exit(Number(result[2]) ? 1 : 0);
