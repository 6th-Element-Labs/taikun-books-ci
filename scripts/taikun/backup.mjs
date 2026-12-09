import path from 'node:path';
import { backupBook } from './recovery.mjs';
const dataDir = path.resolve(process.env.BOOKS_DATA_DIR || '.data');
const { destination } = await backupBook(dataDir);
console.log(`Verified accounting backup: ${destination}`);
