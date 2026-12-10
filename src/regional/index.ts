import { Fyo } from 'fyo';

/** Taikun ships a US chart only. Do not create India GST masters. */
export async function createRegionalRecords(_country: string, _fyo: Fyo) {
  return;
}
