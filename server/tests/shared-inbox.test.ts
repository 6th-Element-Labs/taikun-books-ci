import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { visibleActions } from '../capabilities';
import { evidenceRelayId } from '../contracts';
import { fetchMail } from '../engine/evidence';
import { createSharedInbox } from '../engine/shared-inbox';

test('the shared inbox credential can only submit evidence', () => {
  assert.deepEqual(visibleActions({ id: evidenceRelayId, kind: 'agent', role: 'submitter', companyId: 'pilot' }), ['evidence.ingest']);
});

function message(id: string, from: string, authentication = '') {
  return {
    id,
    raw: Buffer.from([
      `From: ${from}`,
      'To: books@example.test',
      `Subject: Synthetic bill ${id}`,
      `Message-ID: <${id}@example.test>`,
      authentication,
    ].filter(Boolean).join('\r\n') + '\r\n\r\nInvoice 42.00 USD'),
  };
}

test('shared inbox separates local, remote, unknown, and unauthenticated mail and retries delivery', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'books-shared-inbox-'));
  try {
    const tokenFile = path.join(directory, 'token');
    await writeFile(tokenFile, 'pilot-only-test-token');
    const requests: Array<{ url: string; key: string; sender: string }> = [];
    let available = false;
    const sharedInbox = createSharedInbox({
      spool: path.join(directory, 'spool'),
      localSenders: ['owner@example.test'],
      destinations: [{ sender: 'pilot@other.test', origin: 'https://pilot.example.test', tokenFile }],
    }, async (url, options) => {
      assert.equal(new Headers(options?.headers).get('authorization'), 'Bearer pilot-only-test-token');
      const data = JSON.parse(String(options?.body)) as { idempotencyKey: string; fromAddr: string };
      requests.push({ url: String(url), key: data.idempotencyKey, sender: data.fromAddr });
      return available ? Response.json({ result: { id: 'evidence' }, receipt: { id: 'receipt' } })
        : new Response('', { status: 503 });
    });
    const messages = [
      message('1', 'Owner <owner@example.test>'),
      message('2', 'Pilot <PILOT@other.test>', 'Authentication-Results: mx.google.com;\r\n dmarc=pass header.from=other.test'),
      message('3', 'Unknown <unknown@other.test>'),
      message('4', 'Pilot <pilot@other.test>', 'Authentication-Results: mx.google.com; dmarc=fail header.from=other.test'),
    ];
    const mailbox = {
      configured: true, mailAddress: 'books@example.test', sharedInbox,
      fetchUnseen: async () => messages,
    };
    const batch = await fetchMail(mailbox);
    assert.deepEqual(batch.accepted.map(({ source }) => source.id), ['1']);
    assert.equal(batch.acknowledgements.length, 4);
    const spool = path.join(directory, 'spool');
    const counts = async () => (await readdir(spool)).map((file) => path.extname(file)).sort();
    assert.deepEqual(await counts(), ['.held', '.held', '.pending']);

    await sharedInbox.flush();
    assert.deepEqual(await counts(), ['.held', '.held', '.pending']);
    available = true;
    await sharedInbox.flush();
    await fetchMail(mailbox);
    await sharedInbox.flush();
    assert.deepEqual(await counts(), ['.delivered', '.held', '.held']);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0], requests[1]);
    assert.equal(requests[1].sender, 'pilot@other.test');
    assert.equal(requests[1].url, 'https://pilot.example.test/api/v1/operations/evidence.ingest');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
