/* Runs test/geometry.html in real headless Chrome and reports the result.
 *
 * Why this exists: jsdom returns zero-sized DOMRects, so underline POSITIONING
 * — the whole point of the overlay — is invisible to the unit tests.
 *
 *   node test/geometry.mjs            # auto-detect Chrome, then Edge
 *   node test/geometry.mjs --browser "C:\\path\\to\\chrome.exe"
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPage } from './chrome-runner.mjs';

runPage(path.join(path.dirname(fileURLToPath(import.meta.url)), 'geometry.html'),
  { what: 'underline geometry' });
