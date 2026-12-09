import { inflateRawSync } from 'node:zlib';

export type AttachmentRead = {
  filename: string;
  mimeType: string;
  text: string;
  fileBase64?: string;
  fileMime?: string;
};

type PdfDoc = {
  numPages: number;
  getPage: (page: number) => Promise<{
    getTextContent: () => Promise<{ items: Array<{ str?: string }> }>;
  }>;
  destroy: () => Promise<void>;
};

type Pdfjs = {
  getDocument: (src: {
    data: Uint8Array;
    disableWorker: boolean;
    isEvalSupported: boolean;
    useSystemFonts: boolean;
  }) => { promise: Promise<PdfDoc> };
};

let pdfjs: Pdfjs | undefined;

function htmlToText(value: string) {
  return value
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
}

function looksLikeText(bytes: Buffer) {
  const sample = bytes.subarray(0, Math.min(bytes.length, 4000));
  if (sample.includes(0)) return '';
  const text = bytes.toString('utf8');
  if (text.includes('\uFFFD')) return '';
  return text.trim();
}

function isImage(bytes: Buffer, mime: string) {
  if (mime.startsWith('image/')) return true;
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e) return true;
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8) return true;
  const head = bytes.subarray(0, 6).toString('utf8');
  if (head === 'GIF87a' || head === 'GIF89a') return true;
  return bytes.subarray(0, 4).toString('utf8') === 'RIFF' && bytes.subarray(8, 12).toString('utf8') === 'WEBP';
}

async function pdfText(bytes: Buffer) {
  try {
    pdfjs ||= (await import('pdfjs-dist/legacy/build/pdf.mjs')) as Pdfjs;
    const doc = await pdfjs
      .getDocument({
        data: new Uint8Array(bytes),
        disableWorker: true,
        isEvalSupported: false,
        useSystemFonts: true,
      })
      .promise;
    const parts: string[] = [];
    for (let page = 1; page <= doc.numPages; page += 1) {
      const content = await (await doc.getPage(page)).getTextContent();
      parts.push(content.items.map((item) => item.str || '').join(' '));
    }
    await doc.destroy();
    return parts.join('\n');
  } catch {
    return '';
  }
}

function entryText(raw: Buffer, name: string) {
  if (!raw.length || /Content_Types|\.rels$/i.test(name)) return '';
  if (isImage(raw, '')) return '';
  const asText = raw.toString('utf8');
  if (/\.(xml|html?|svg)$/i.test(name) || asText.includes('<')) return htmlToText(asText);
  return looksLikeText(raw);
}

function inflateEntry(bytes: Buffer, method: number) {
  if (method === 0) return Buffer.from(bytes);
  if (method === 8) return inflateRawSync(bytes);
  return Buffer.alloc(0);
}

function textAt(bytes: Buffer, localOff: number, method: number, compSize: number, name: string) {
  if (localOff + 30 > bytes.length || bytes.readUInt32LE(localOff) !== 0x04034b50) return '';
  const nameLen = bytes.readUInt16LE(localOff + 26);
  const extraLen = bytes.readUInt16LE(localOff + 28);
  const dataStart = localOff + 30 + nameLen + extraLen;
  const dataEnd = dataStart + compSize;
  if (dataEnd > bytes.length) return '';
  try {
    return entryText(inflateEntry(bytes.subarray(dataStart, dataEnd), method), name);
  } catch {
    return '';
  }
}

function zipFromCentral(bytes: Buffer) {
  let end = -1;
  const start = Math.max(0, bytes.length - 22 - 65535);
  for (let index = bytes.length - 22; index >= start; index -= 1) {
    if (bytes.readUInt32LE(index) === 0x06054b50) {
      end = index;
      break;
    }
  }
  if (end < 0) return '';
  const count = bytes.readUInt16LE(end + 10);
  let cursor = bytes.readUInt32LE(end + 16);
  const parts: string[] = [];
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > bytes.length || bytes.readUInt32LE(cursor) !== 0x02014b50) break;
    const method = bytes.readUInt16LE(cursor + 10);
    const compSize = bytes.readUInt32LE(cursor + 20);
    const nameLen = bytes.readUInt16LE(cursor + 28);
    const extraLen = bytes.readUInt16LE(cursor + 30);
    const commentLen = bytes.readUInt16LE(cursor + 32);
    const localOff = bytes.readUInt32LE(cursor + 42);
    const name = bytes.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    const text = textAt(bytes, localOff, method, compSize, name);
    if (text) parts.push(text);
  }
  return parts.join('\n');
}

function zipFromLocal(bytes: Buffer) {
  const parts: string[] = [];
  let offset = 0;
  while (offset + 30 <= bytes.length && bytes.readUInt32LE(offset) === 0x04034b50) {
    const method = bytes.readUInt16LE(offset + 8);
    const compSize = bytes.readUInt32LE(offset + 18);
    const nameLen = bytes.readUInt16LE(offset + 26);
    const extraLen = bytes.readUInt16LE(offset + 28);
    const name = bytes.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const dataEnd = dataStart + compSize;
    if (!compSize || dataEnd > bytes.length) break;
    offset = dataEnd;
    if (name.endsWith('/')) continue;
    try {
      const text = entryText(inflateEntry(bytes.subarray(dataStart, dataEnd), method), name);
      if (text) parts.push(text);
    } catch {
      continue;
    }
  }
  return parts.join('\n');
}

async function textOf(bytes: Buffer, mime: string) {
  if (!bytes.length) return '';
  if (mime === 'text/html') return htmlToText(bytes.toString('utf8'));
  if (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'message/rfc822'
  )
    return bytes.toString('utf8').trim();
  if (bytes.subarray(0, 5).toString('latin1').startsWith('%PDF')) {
    if (!bytes.includes('%%EOF')) return '';
    return pdfText(bytes);
  }
  if (bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50)
    return zipFromCentral(bytes) || zipFromLocal(bytes);
  if (isImage(bytes, mime)) return '';
  return looksLikeText(bytes);
}

export async function readAttachment(
  bytes: Buffer,
  mimeType: string,
  filename: string,
): Promise<AttachmentRead> {
  const mime = (mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase();
  const text = (await textOf(bytes, mime)).replace(/\u0000/g, '').trim();
  const sendFile = isImage(bytes, mime) || text.length < 40;
  return {
    filename: filename || 'attachment',
    mimeType: mime,
    text,
    ...(sendFile
      ? {
          fileBase64: bytes.toString('base64'),
          fileMime: isImage(bytes, mime) ? mime.startsWith('image/') ? mime : 'image/png' : mime,
        }
      : {}),
  };
}
