/* Runs test/flows.html in real headless Chrome.
 *
 * Covers what geometry.html deliberately skips: live.js deciding for itself
 * whether to attach, the suggestion card being clicked, and the edit landing
 * through document.execCommand with the native undo stack intact.
 *
 *   node test/flows.mjs            # auto-detect Chrome, then Edge
 *   node test/flows.mjs --browser "C:\\path\\to\\chrome.exe"
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPage } from './chrome-runner.mjs';

runPage(path.join(path.dirname(fileURLToPath(import.meta.url)), 'flows.html'),
  { what: 'the live editing flow' });
