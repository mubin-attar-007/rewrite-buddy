/* Manifest and extension-folder tests.
 *
 * These exist because of a failure that every other suite passed through
 * happily: Chrome refused to load the extension at all. It rejects any tree
 * containing a file or folder whose name starts with "_", and it walks every
 * level -- so a `.venv/` of Python `__pycache__` folders beside the manifest
 * was enough to make the whole thing unloadable, with no hint which file was
 * at fault beyond the name `__pycache__`.
 *
 * Unit tests cannot catch that, because they read the modules directly and
 * never ask Chrome's opinion. So this suite checks the two things Chrome
 * checks before it will run a single line: that every path the manifest names
 * exists, and that nothing in the folder carries a reserved name.
 */
import fs from 'node:fs';
import path from 'node:path';

const EXT = new URL('../extension/', import.meta.url);
const EXT_DIR = path.resolve(EXT.pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const manifest = JSON.parse(fs.readFileSync(new URL('manifest.json', EXT), 'utf8'));

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  <- ' + extra : '')); }
}

console.log('== the manifest itself ==');
check('it is manifest v3', manifest.manifest_version === 3, String(manifest.manifest_version));
check('it has a name and a version', !!manifest.name && !!manifest.version);
check('it declares a content security policy',
  !!manifest.content_security_policy?.extension_pages);
check('it exposes no file to web pages',
  manifest.web_accessible_resources === undefined,
  'web_accessible_resources is declared');
check('no website can message it',
  manifest.externally_connectable === undefined,
  'externally_connectable is declared');

/* Walk every path the manifest names. A missing file here is the class of bug
   that loads fine until the one moment the file is needed. */
function referenced(node, out = []) {
  if (typeof node === 'string') {
    if (/\.(js|css|html|png|json)$/.test(node) && !node.includes('://')) out.push(node);
  } else if (Array.isArray(node)) {
    node.forEach((n) => referenced(n, out));
  } else if (node && typeof node === 'object') {
    Object.values(node).forEach((n) => referenced(n, out));
  }
  return out;
}

console.log('\n== every file the manifest names exists ==');
const refs = [...new Set(referenced(manifest))];
check('the manifest names some files', refs.length > 10, `${refs.length} found`);
const missing = refs.filter((r) => !fs.existsSync(path.join(EXT_DIR, r)));
check('none of them is missing', missing.length === 0, missing.join(', '));
console.log(`    ${refs.length} file references, ${refs.length - missing.length} present`);

/* Chrome: "Filenames starting with '_' are reserved for use by the system."
   _locales and _metadata are the documented exceptions. */
console.log('\n== nothing in extension/ carries a name Chrome reserves ==');
const ALLOWED = new Set(['_locales', '_metadata']);
const reserved = [];
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('_') && !ALLOWED.has(entry.name)) {
      reserved.push(path.relative(EXT_DIR, path.join(dir, entry.name)));
    }
    if (entry.isDirectory()) walk(path.join(dir, entry.name));
  }
})(EXT_DIR);
check('no reserved name anywhere in the tree', reserved.length === 0, reserved.join(', '));

/* The extension folder must hold only what ships: a stray venv or node_modules
   would both bloat a package and drag reserved names back in. */
const strays = fs.readdirSync(EXT_DIR)
  .filter((n) => ['node_modules', '.venv', 'venv', 'dist', 'build', '__pycache__'].includes(n));
check('no build or dependency folder sits inside it', strays.length === 0, strays.join(', '));
const pyFiles = [];
(function walkPy(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkPy(full);
    else if (/\.(py|pyc)$/.test(entry.name)) pyFiles.push(path.relative(EXT_DIR, full));
  }
})(EXT_DIR);
check('no Python file ships inside it', pyFiles.length === 0, pyFiles.join(', '));

/* Every relative reference inside the folder must resolve inside the folder.
   An extension cannot reach above its own root: Chrome serves nothing from
   there, so a path that escapes is a 404 at run time and nothing earlier.
   options.html, popup.html and welcome.html all legitimately climb one level
   to reach content/ and background/, which is why "contains ../" is not by
   itself the test -- where it lands is. */
console.log('\n== nothing inside extension/ reaches outside it ==');
const REF = /(?:src|href)="([^"]+)"|from\s+'([^']+)'|import\('([^']+)'/g;
const escapes = [];
let checkedRefs = 0;
(function walkRefs(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { walkRefs(full); continue; }
    if (!/\.(html|js)$/.test(entry.name)) continue;
    const text = fs.readFileSync(full, 'utf8');
    for (const m of text.matchAll(REF)) {
      const ref = m[1] || m[2] || m[3];
      if (!ref || /^(https?:|chrome|data:|#|\/\/)/.test(ref)) continue;
      checkedRefs++;
      const resolved = path.resolve(path.dirname(full), ref);
      if (!resolved.startsWith(EXT_DIR + path.sep)) {
        escapes.push(`${path.relative(EXT_DIR, full)} -> ${ref}`);
      } else if (!fs.existsSync(resolved)) {
        escapes.push(`${path.relative(EXT_DIR, full)} -> ${ref} (missing)`);
      }
    }
  }
})(EXT_DIR);
check('some relative references were found to check', checkedRefs > 10, `${checkedRefs}`);
check('every one resolves to a real file inside extension/',
  escapes.length === 0, escapes.join('; '));
console.log(`    ${checkedRefs} references checked`);

/* An icon whose real size does not match its name is silently rescaled by
   Chrome, which is how a blurry toolbar icon happens. PNG stores width and
   height as big-endian uint32 at bytes 16 and 20 of the IHDR chunk. */
console.log('\n== the icons are the sizes their names claim ==');
for (const size of [16, 32, 48, 128]) {
  const file = path.join(EXT_DIR, 'icons', `icon${size}.png`);
  if (!fs.existsSync(file)) { check(`icon${size}.png exists`, false); continue; }
  const head = fs.readFileSync(file).subarray(0, 24);
  const isPng = head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const w = head.readUInt32BE(16), h = head.readUInt32BE(20);
  check(`icon${size}.png is a ${size}x${size} PNG`, isPng && w === size && h === size,
    isPng ? `${w}x${h}` : 'not a PNG');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
