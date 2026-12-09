import { backup, DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, mkdir, mkdtemp, readdir, lstat, copyFile, readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

async function hash(path) { const h = createHash('sha256'); for await (const chunk of createReadStream(path)) h.update(chunk); return h.digest('hex'); }
function integrity(path) { const uri = pathToFileURL(path); uri.searchParams.set('immutable', '1'); const db = new DatabaseSync(uri.href, { readOnly: true }); try { const rows = db.prepare('PRAGMA integrity_check').all(); if (rows.length !== 1 || Object.values(rows[0])[0] !== 'ok') throw Error('SQLite integrity check failed'); } finally { db.close(); } }
async function walk(dir, base = dir) { const result = []; for (const e of await readdir(dir, { withFileTypes: true })) { const p = join(dir, e.name), rel = relative(base, p); if (e.isSymbolicLink()) throw Error('symlink in state'); if (e.isDirectory()) result.push(...await walk(p, base)); else if (e.isFile()) result.push(rel); else throw Error('unsupported state entry'); } return result.sort(); }
// Caller is responsible for a single environment-wide lock and confirmed shutdown of all writers.
export async function snapshot({ source, destination }) {
  source = resolve(source); destination = resolve(destination);
  const rel = relative(source, destination); if (!rel || (!rel.startsWith(`..${sep}`) && rel !== '..')) throw Error('destination inside state');
  if (!(await lstat(source)).isDirectory()) throw Error('invalid state directory');
  await mkdir(destination, { mode: 0o700 });
  try {
    const files = [];
    for (const name of await walk(source)) {
      if (name.endsWith('-wal') || name.endsWith('-shm') || name === '.runtime.lock') continue;
      const src = join(source, name), dst = join(destination, name); await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
      const fd = await open(src, 'r'); let header; try { const buf = Buffer.alloc(16); const { bytesRead } = await fd.read(buf, 0, 16, 0); header = buf.subarray(0, bytesRead).toString('binary'); } finally { await fd.close(); }
      if (header === 'SQLite format 3\0') {
        // Writers must already be stopped and fenced. A private writable staging copy
        // lets SQLite read a WAL database even when the source mount is read-only.
        const stage = await mkdtemp(join(destination, '.sqlite-stage-'));
        try {
          const staged = join(stage, 'database.sqlite');
          await copyFile(src, staged);
          try { const wal = await lstat(src + '-wal'); if (!wal.isFile() || wal.isSymbolicLink()) throw Error('unsupported SQLite WAL'); await copyFile(src + '-wal', staged + '-wal'); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
          const db = new DatabaseSync(staged, { readOnly: true }); try { await backup(db, dst); } finally { db.close(); }
          // Normalize only the independent backup so verification never creates sidecars.
          const copy = new DatabaseSync(dst);
          try { const result = copy.prepare('PRAGMA journal_mode=DELETE').get(); if (result.journal_mode !== 'delete') throw Error('SQLite snapshot journal mode not normalized'); }
          finally { copy.close(); }
          integrity(dst);
        } finally { await rm(stage, { recursive: true, force: true }); }
      } else await copyFile(src, dst);
      files.push({ path: name, sha256: await hash(dst), sqlite: header === 'SQLite format 3\0' });
    }
    await writeFile(join(destination, 'snapshot-manifest.json'), JSON.stringify({ version: 1, files }) + '\n', { mode: 0o600, flag: 'wx' });
    await verifySnapshot(destination); return files.length;
  } catch (error) { await rm(destination, { recursive: true, force: true }); throw error; }
}
export async function verifySnapshot(directory) {
  directory = resolve(directory); const manifest = JSON.parse(await readFile(join(directory, 'snapshot-manifest.json'), 'utf8'));
  if (manifest.version !== 1 || !Array.isArray(manifest.files)) throw Error('invalid manifest');
  const actual = await walk(directory); const seen = new Set();
  for (const item of manifest.files) {
    if (!item || typeof item.path !== 'string' || item.path === 'snapshot-manifest.json' || item.path.split('/').some(x => !x || x === '.' || x === '..') || !/^[a-f0-9]{64}$/.test(item.sha256 || '') || typeof item.sqlite !== 'boolean' || seen.has(item.path)) throw Error('invalid manifest entry');
    seen.add(item.path); const path = resolve(directory, item.path); const rel = relative(directory, path); if (!rel || rel === '..' || rel.startsWith(`..${sep}`)) throw Error('path escape');
    if (await hash(path) !== item.sha256) throw Error('snapshot hash mismatch');
  }
  if (actual.length !== seen.size + 1 || actual.some(x => x !== 'snapshot-manifest.json' && !seen.has(x))) throw Error('unexpected snapshot file');
  for (const item of manifest.files) if (item.sqlite) integrity(resolve(directory, item.path));
  return seen.size;
}
