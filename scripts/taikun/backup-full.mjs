import { backupFullBook } from './full-recovery.mjs';
const dataDir = process.env.BOOKS_DATA_DIR || '.data';
const { bundle, manifest } = await backupFullBook(dataDir, { revision: process.env.BOOKS_REVISION, outputDir: process.env.BOOKS_RECOVERY_DIR });
console.log(JSON.stringify({ bundle, revision: manifest.revision, evidence: Object.keys(manifest.files).length - 4 }));
