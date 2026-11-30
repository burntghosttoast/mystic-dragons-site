// Builds MysticDragonsBids-<version>.zip and uploads it to CurseForge as a Release.
// Run by .github/workflows/addon-release.yml. Needs CF_API_KEY (a CurseForge API token, stored as a GitHub secret).
//   node addon/release.mjs            build and upload
//   node addon/release.mjs --dry      build only, and show which game version it would pick
import { readFileSync, existsSync, rmSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT = 1842342;
const API = 'https://wow.curseforge.com/api';
const here = dirname(fileURLToPath(import.meta.url));
const toc = readFileSync(join(here, 'MysticDragonsBids', 'MysticDragonsBids.toc'), 'utf8');
const field = k => (toc.match(new RegExp(`^## ${k}:\\s*(.+)$`, 'm')) || [])[1]?.trim();
const version = field('Version');
const iface = field('Interface');
const dry = process.argv.includes('--dry');
if (!version) throw new Error('No ## Version in the .toc');
// On a push, only upload when the version in the .toc actually changed.
const prev = process.env.PREV_SHA;
if (prev && !/^0+$/.test(prev)) {
  try {
    const old = execSync(`git show ${prev}:addon/MysticDragonsBids/MysticDragonsBids.toc`, { encoding: 'utf8' });
    const oldVersion = (old.match(/^## Version:\s*(.+)$/m) || [])[1]?.trim();
    if (oldVersion === version) { console.log(`Version is still ${version}: nothing to upload.`); process.exit(0); }
  } catch (_) {}
}

// The zip has the MysticDragonsBids folder at the top, like every WoW addon.
const zip = join(here, `MysticDragonsBids-${version}.zip`);
if (existsSync(zip)) rmSync(zip);
execSync(`zip -qr "${zip}" MysticDragonsBids -x "*.DS_Store"`, { cwd: here, stdio: 'inherit' });
console.log(`Built ${zip}`);

// What changed: commit subjects that touched the addon since the last addon tag.
let changelog = `Version ${version}.`;
try {
  const tags = execSync('git tag --list "addon-v*" --sort=-creatordate', { encoding: 'utf8' }).split('\n').filter(Boolean);
  const prev = tags.find(t => t !== `addon-v${version}`);
  const range = prev ? `${prev}..HEAD` : 'HEAD~15..HEAD';
  const lines = execSync(`git log ${range} --pretty=format:%s -- addon/MysticDragonsBids`, { encoding: 'utf8' }).split('\n').filter(Boolean);
  if (lines.length) changelog = lines.map(l => '- ' + l.replace(/^Addon( [\d.]+)?:\s*/i, '')).join('\n');
} catch (_) {}

const key = process.env.CF_API_KEY;
if (!key && !dry) throw new Error('CF_API_KEY isn’t set. Add it under the repo’s Settings → Secrets and variables → Actions.');
const headers = key ? { 'X-Api-Token': key } : {};

// Pick the WoW: Forever game version. CurseForge lists game versions under version types;
// look for a type named like "Forever", then its newest version. Override with CF_GAME_VERSION=<name or id>.
async function gameVersion() {
  const [types, versions] = await Promise.all([
    fetch(`${API}/game/version-types`, { headers }).then(r => r.json()),
    fetch(`${API}/game/versions`, { headers }).then(r => r.json()),
  ]);
  const want = process.env.CF_GAME_VERSION;
  if (want) {
    const v = versions.find(v => String(v.id) === want || v.name === want);
    if (!v) throw new Error(`No game version named ${want}.`);
    return v;
  }
  const forever = types.filter(t => /forever/i.test(`${t.name} ${t.slug}`)).map(t => t.id);
  const mine = versions.filter(v => forever.includes(v.gameVersionTypeID));
  if (!mine.length) {
    console.log('Game version types CurseForge offers for WoW:');
    for (const t of types) console.log(`  ${t.id}  ${t.name} (${t.slug})`);
    throw new Error(`Couldn’t find a WoW: Forever game version (this addon’s Interface is ${iface}). Pick one from the list above and set CF_GAME_VERSION.`);
  }
  mine.sort((a, b) => b.id - a.id);
  return mine[0];
}

const gv = await gameVersion().catch(e => { if (dry && !key) { console.log('(dry run without a key: skipped the game version lookup)'); return null; } throw e; });
if (gv) console.log(`Game version: ${gv.name} (id ${gv.id})`);
console.log(`Changelog:\n${changelog}`);
if (dry) process.exit(0);

const form = new FormData();
form.append('metadata', JSON.stringify({ changelog, changelogType: 'markdown', displayName: `Mystic Dragons Bids ${version}`, gameVersions: [gv.id], releaseType: 'release' }));
form.append('file', new Blob([readFileSync(zip)], { type: 'application/zip' }), `MysticDragonsBids-${version}.zip`);
const r = await fetch(`${API}/projects/${PROJECT}/upload-file`, { method: 'POST', headers, body: form });
const out = await r.text();
if (!r.ok) throw new Error(`CurseForge said ${r.status}: ${out}`);
console.log(`Uploaded to CurseForge: ${out}`);
