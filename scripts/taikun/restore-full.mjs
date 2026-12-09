import { restoreFullBook } from './full-recovery.mjs';
const source = process.argv[2];
const destination = process.env.BOOKS_DATA_DIR;
if (!source || !destination)
  throw new Error('Set BOOKS_DATA_DIR to a new directory and provide a verified recovery bundle');
const { revision, instanceId } = await restoreFullBook(source, destination);
console.log(JSON.stringify({ destination, revision, instanceId }));
