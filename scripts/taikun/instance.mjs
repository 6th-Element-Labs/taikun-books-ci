import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

export function deploymentId(raw = process.env.BOOKS_INSTANCE_ID || 'taikun') {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(raw))
    throw new Error('BOOKS_INSTANCE_ID must be a lowercase deployment name');
  return raw;
}

export async function ensureInstance(dataDir, instanceId = deploymentId()) {
  const file = path.join(dataDir, 'instance.json');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  try {
    await writeFile(file, JSON.stringify({ instanceId }) + '\n', { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (JSON.parse(await readFile(file, 'utf8')).instanceId !== instanceId)
    throw new Error('Data directory belongs to a different Books instance');
  return instanceId;
}
