import { createHash } from 'node:crypto';

export const reusedMessagePrefix = 'reused-message:';

export function reusedMessageId(raw: Buffer) {
  return reusedMessagePrefix + createHash('sha256').update(raw).digest('hex');
}

export type ParsedAttachment = {
  filename: string;
  mimeType: string;
  bytes: Buffer;
};

export type ParsedMail = {
  messageId: string;
  subject: string;
  from: string;
  to: string;
  cc: string;
  deliveredTo: string;
  originalTo: string;
  date: string;
  text: string;
  attachments: ParsedAttachment[];
};

function unfold(raw: string) {
  return raw.replace(/\r\n[ \t]+/g, ' ').replace(/\n[ \t]+/g, ' ');
}

function headerMap(block: string) {
  const headers: Record<string, string> = {};
  for (const line of unfold(block).split(/\r?\n/)) {
    const cut = line.indexOf(':');
    if (cut < 1) continue;
    const key = line.slice(0, cut).trim().toLowerCase();
    const value = line.slice(cut + 1).trim();
    headers[key] = headers[key] ? `${headers[key]}, ${value}` : value;
  }
  return headers;
}

function decodeQuotedPrintable(value: string) {
  return value
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
}

function decodePart(headers: Record<string, string>, body: Buffer) {
  const encoding = (headers['content-transfer-encoding'] || '').toLowerCase();
  if (encoding === 'base64')
    return Buffer.from(body.toString('ascii').replace(/\s+/g, ''), 'base64');
  if (encoding === 'quoted-printable')
    return Buffer.from(decodeQuotedPrintable(body.toString('latin1')), 'latin1');
  return body;
}

function param(header: string, name: string) {
  const match = header.match(new RegExp(`${name}\\s*=\\s*"?([^";\\r\\n]+)"?`, 'i'));
  return match?.[1]?.trim() || '';
}

function htmlToText(html: string) {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractText(bytes: Buffer, mimeType: string) {
  if (mimeType === 'text/html') return htmlToText(bytes.toString('utf8'));
  if (mimeType.startsWith('text/')) return bytes.toString('utf8').trim();
  const sample = bytes.subarray(0, Math.min(bytes.length, 4000));
  if (sample.includes(0)) return '';
  const text = bytes.toString('utf8');
  if (text.includes('\uFFFD')) return '';
  if (/^%PDF/i.test(text)) return '';
  return text.trim();
}

export function textFromBytes(bytes: Buffer, mimeType: string) {
  return extractText(bytes, mimeType) || 'could not extract text';
}

function parseEntity(raw: Buffer): {
  headers: Record<string, string>;
  text: string;
  attachments: ParsedAttachment[];
} {
  const source = raw.toString('latin1');
  const split = source.match(/\r?\n\r?\n/);
  const headerBlock = split ? source.slice(0, split.index) : source;
  const body = split
    ? Buffer.from(source.slice((split.index || 0) + split[0].length), 'latin1')
    : Buffer.alloc(0);
  const headers = headerMap(headerBlock);
  const contentType = headers['content-type'] || 'text/plain';
  const mime = contentType.split(';')[0].trim().toLowerCase() || 'text/plain';
  const disposition = headers['content-disposition'] || '';
  const filename =
    param(disposition, 'filename') || param(contentType, 'name') || '';
  if (mime.startsWith('multipart/')) {
    const boundary = param(contentType, 'boundary');
    const attachments: ParsedAttachment[] = [];
    const texts: string[] = [];
    if (!boundary) return { headers, text: '', attachments };
    const marker = `--${boundary}`;
    const parts = body.toString('latin1').split(marker).slice(1);
    const alternative = mime === 'multipart/alternative';
    const plainTexts: string[] = [];
    for (const part of parts) {
      if (part.startsWith('--')) break;
      const inner = parseEntity(Buffer.from(part.replace(/^\r?\n/, ''), 'latin1'));
      const innerMime = (inner.headers['content-type'] || 'text/plain')
        .split(';')[0]
        .trim()
        .toLowerCase();
      if (alternative && innerMime === 'text/plain') plainTexts.push(inner.text);
      texts.push(inner.text);
      attachments.push(...inner.attachments);
    }
    // multipart/alternative carries the same body in several formats.
    // Keep the plain-text form only; fall back to the other forms when absent.
    const chosen = alternative && plainTexts.some(Boolean) ? plainTexts : texts;
    return { headers, text: chosen.filter(Boolean).join('\n'), attachments };
  }
  const bytes = decodePart(headers, body);
  if (/attachment/i.test(disposition) || filename) {
    return {
      headers,
      text: '',
      attachments: [
        {
          filename: filename || 'attachment',
          mimeType: mime,
          bytes,
        },
      ],
    };
  }
  return { headers, text: extractText(bytes, mime), attachments: [] };
}

export function parseRfc822(raw: Buffer, headersOnly = false): ParsedMail {
  const entity = headersOnly
    ? { headers: headerMap(raw.subarray(0, 128 * 1024).toString('utf8').split(/\r?\n\r?\n/, 1)[0]),
        text: '', attachments: [] }
    : parseEntity(raw);
  const headers = entity.headers;
  const subject = headers.subject || '';
  const date = headers.date || new Date().toISOString();
  const headerId = headers['message-id'];
  const messageId = headerId && headerId.length <= 300
    ? headerId : 'sha256:' + createHash('sha256').update(raw).digest('hex');
  return {
    messageId,
    subject,
    from: headers.from || '',
    to: headers.to || '',
    cc: headers.cc || '',
    deliveredTo: headers['delivered-to'] || '',
    originalTo: headers['x-original-to'] || '',
    date,
    text: entity.text,
    attachments: entity.attachments,
  };
}

export function addressedToBooks(mail: ParsedMail, address: string) {
  const needle = address.toLowerCase();
  return [mail.to, mail.cc, mail.deliveredTo, mail.originalTo]
    .join(' ')
    .toLowerCase()
    .includes(needle);
}

export function fromOwnMailbox(mail: ParsedMail, identities: string[]) {
  const from = mail.from.toLowerCase();
  return identities.some((id) => id && from.includes(id.toLowerCase()));
}
