/// <reference path="./better-sqlite3.d.ts" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { readAttachment } from '../engine/read-attachment';
import { extractReceipt } from '../engine/extract-receipt';

function zipEntry(name: string, data: Buffer) {
  const compressed = deflateRawSync(data);
  const nameBuf = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  return Buffer.concat([local, nameBuf, compressed]);
}

function minimalPdf(text: string) {
  const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n`,
    `4 0 obj << /Length ${stream.length} >> stream\n${stream}\nendstream endobj\n`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n',
  ];
  let body = '%PDF-1.4\n';
  const offsets = [0];
  for (const object of objects) {
    offsets.push(Buffer.byteLength(body));
    body += object;
  }
  const xref = Buffer.byteLength(body);
  let trailer = `xref\n0 ${objects.length + 1}\n`;
  trailer += '0000000000 65535 f \n';
  for (let index = 1; index <= objects.length; index += 1)
    trailer += `${String(offsets[index]).padStart(10, '0')} 00000 n \n`;
  trailer += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(body + trailer);
}

test('a PDF yields its text', async () => {
  const read = await readAttachment(minimalPdf('Staples 42.50'), 'application/pdf', 'receipt.pdf');
  assert.match(read.text, /Staples 42\.50/);
  assert.equal(read.text.includes('could not extract text'), false);
});

test('a compressed office file yields the document text', async () => {
  const xml = Buffer.from('<w:t>Vendor Acme</w:t><w:t>88.10</w:t>');
  const read = await readAttachment(
    zipEntry('word/document.xml', xml),
    'application/octet-stream',
    'note.docx',
  );
  assert.match(read.text, /Vendor Acme/);
  assert.match(read.text, /88\.10/);
});

test('an image and an unknown file are both sent to the model', async () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const image = await readAttachment(png, 'image/png', 'receipt.png');
  const unknown = await readAttachment(
    Buffer.from([0, 1, 2, 3, 255, 0, 9, 8]),
    'application/octet-stream',
    'scan.bin',
  );
  assert.equal(image.text, '');
  assert.equal(unknown.text, '');
  assert.ok(image.fileBase64);
  assert.ok(unknown.fileBase64);
  const original = globalThis.fetch;
  process.env.BOOKS_LLM_API_KEY = 'test-key';
  process.env.BOOKS_LLM_BASE_URL = 'https://example.test/v1';
  delete process.env.BOOKS_LLM_MODEL;
  let seen = '';
  globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
    seen = String(init?.body || '');
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                vendor: 'Cafe',
                date: '2026-09-01',
                total: '12.00',
                currency: 'USD',
                tax: '',
                summary: 'Lunch',
                howPaid: 'company',
                suggestedAccount: 'Meals and Entertainment',
              }),
            },
          },
        ],
        usage: { total_tokens: 20 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;
  try {
    const fields = await extractReceipt({
      text: '> Begin forwarded message:',
      files: [image, unknown],
    });
    assert.equal(fields.vendor, 'Cafe');
    assert.equal(fields.total, '12.00');
    assert.equal(fields.howPaid, 'company');
    assert.match(seen, /receipt\.png/);
    assert.match(seen, /scan\.bin/);
    assert.match(seen, /gpt-6-luna/);
    assert.match(seen, /"reasoning_effort":"none"/);
    assert.equal(seen.includes('test-key'), false);
  } finally {
    globalThis.fetch = original;
    delete process.env.BOOKS_LLM_API_KEY;
    delete process.env.BOOKS_LLM_BASE_URL;
  }
});
