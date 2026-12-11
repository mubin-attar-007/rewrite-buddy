/* Shared launcher for the real-browser suites.
 *
 * jsdom returns zero-sized DOMRects and has no execCommand, so two things are
 * invisible to the unit tests: where underlines land, and whether applying a
 * fix actually edits the field the way a browser does. Real Chrome is the only
 * honest judge of either. --dump-dom prints the DOM after the scripts have
 * run, so each page asserts and we read its verdict out of <pre id="out">.
 *
 * Skips (exit 0) rather than fails when no Chromium browser is installed, so
 * the suite still runs on a machine without one.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CANDIDATES = [
  path.join(process.env['ProgramFiles'] || '', 'Google/Chrome/Application/chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] || '', 'Google/Chrome/Application/chrome.exe'),
  path.join(process.env['LOCALAPPDATA'] || '', 'Google/Chrome/Application/chrome.exe'),
  path.join(process.env['ProgramFiles'] || '', 'Microsoft/Edge/Application/msedge.exe'),
  path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft/Edge/Application/msedge.exe'),
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

export function findBrowser(argv = process.argv) {
  const i = argv.indexOf('--browser');
  if (i !== -1 && argv[i + 1]) return argv[i + 1];
  return CANDIDATES.find((p) => p && fs.existsSync(p)) || null;
}

export function runPage(pageFile, { what = 'this' } = {}) {
  const browser = findBrowser();
  if (!browser) {
    console.log(`SKIP  no Chrome or Edge found — ${what} is unverified here.`);
    console.log('      Install Chrome, or pass --browser <path>, to check it.');
    process.exit(0);
  }

  // A throwaway profile: never touch the user's real browser data.
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-run-'));
  let dom = '';
  try {
    dom = execFileSync(browser, [
      '--headless=new', '--disable-gpu', '--no-first-run',
      '--no-default-browser-check', '--disable-extensions', '--hide-scrollbars',
      '--force-device-scale-factor=1', '--window-size=1200,900',
      '--user-data-dir=' + profile,
      '--virtual-time-budget=30000',
      /* Lets a file:// page fetch its sibling files, which is how flows.html
       * gets hold of the real 1.4MB word list. A stub list is not an option
       * there: live.js asks for one on the first focus anywhere on the page,
       * so a short stand-in would make every ordinary word unknown and every
       * later assertion on that page meaningless. Safe here because the
       * profile is a throwaway directory and the page is ours. */
      '--allow-file-access-from-files',
      '--dump-dom',
      'file:///' + pageFile.replace(/\\/g, '/'),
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
}
