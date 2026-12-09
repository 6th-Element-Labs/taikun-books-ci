import { access } from 'node:fs/promises';
import path from 'node:path';
import { restoreBook } from './recovery.mjs';
const backup = process.argv[2];
if (!backup)
  throw new Error('Usage: node scripts/taikun/restore.mjs <verified-backup.sqlite>');
const dataDir = path.resolve(process.env.BOOKS_DATA_DIR || '.data');
await restoreBook(dataDir, backup);
const previous = path.join(dataDir, 'taikun.sqlite.before-restore');
try {
  await access(previous);
  console.log(
    'Accounting database restored. Previous database retained as taikun.sqlite.before-restore.',
  );
} catch {
  console.log('Accounting database restored onto a fresh host.');
}
