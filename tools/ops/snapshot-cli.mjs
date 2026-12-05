import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { verifySnapshot } from './snapshot.mjs';

// A rehearsal always creates a fresh temporary directory. It never writes to the source.
export async function restoreRehearsal(source) {
  source = resolve(source);
  await verifySnapshot(source);
  const target = await mkdtemp(join(tmpdir(), 'telegram-restore-rehearsal-'));
  try {
    const manifest = JSON.parse(await readFile(join(source, 'snapshot-manifest.json'), 'utf8'));
    for (const { path } of manifest.files) {
      const dest = join(target, path);
      await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
      await copyFile(join(source, path), dest, constants.COPYFILE_EXCL);
    }
    await copyFile(join(source, 'snapshot-manifest.json'), join(target, 'snapshot-manifest.json'), constants.COPYFILE_EXCL);
    await verifySnapshot(target);
    return target;
  } catch (error) { await rm(target, { recursive: true, force: true }); throw error; }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  const [command, source, flag, ...rest] = process.argv.slice(2);
  try {
    if (!source || rest.length || (command === 'verify' && flag !== undefined) || (command === 'restore-rehearsal' && flag !== '--synthetic') || !['verify', 'restore-rehearsal'].includes(command)) throw Error('usage: verify SNAPSHOT | restore-rehearsal SNAPSHOT --synthetic');
    if (command === 'verify') console.log(`verified files: ${await verifySnapshot(source)}`);
    else console.log(`synthetic rehearsal restored to: ${await restoreRehearsal(source)}`);
  } catch (error) { console.error(`snapshot check failed: ${error.message}`); process.exitCode = 1; }
}
