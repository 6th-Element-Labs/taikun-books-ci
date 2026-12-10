import { createServer } from 'node:http';

const upstream = process.env.LITELLM_UPSTREAM || 'http://litellm:4000';
const models = new Set(['books-receipt', 'books-receipt-byok']);
const providerKey = /^sk-[A-Za-z0-9_-]{16,512}$/;
const limit = 26 * 1024 * 1024;

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

function contentPart(part) {
  if (part?.type === 'text' && typeof part.text === 'string')
    return { type: 'text', text: part.text };
  if (part?.type === 'image_url' && /^data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(part.image_url?.url))
    return { type: 'image_url', image_url: { url: part.image_url.url } };
  if (part?.type === 'file' && /^data:[a-z0-9.+/-]+;base64,[A-Za-z0-9+/=]+$/i.test(part.file?.file_data))
    return { type: 'file', file: { file_data: part.file.file_data, filename: String(part.file.filename || 'receipt').slice(0, 160) } };
  throw new Error('Unsupported content part');
}

function sanitize(body) {
  if (!models.has(body?.model) || !Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > 2)
    throw new Error('Unexpected inference request');
  const messages = body.messages.map(({ role, content }) => {
    if (!['system', 'user'].includes(role)) throw new Error('Unexpected message role');
    if (typeof content === 'string') return { role, content };
    if (role === 'user' && Array.isArray(content) && content.length <= 24)
      return { role, content: content.map(contentPart) };
    throw new Error('Unexpected message content');
  });
  const isByok = body.model === 'books-receipt-byok';
  if (isByok && (typeof body.api_key !== 'string' || !providerKey.test(body.api_key)))
    throw new Error('Provider key required');
  if (!isByok && body.api_key !== undefined) throw new Error('Use the assigned model');
  return {
    model: body.model,
    ...(isByok ? { api_key: body.api_key } : {}),
    messages, temperature: 0, reasoning_effort: 'none', response_format: { type: 'json_object' },
  };
}

const server = createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/readyz') {
    try {
      const health = await fetch(upstream + '/health/readiness', { signal: AbortSignal.timeout(2000) });
      await health.body?.cancel();
      if (health.ok) return json(response, 200, { status: 'ready', service: 'books-inference' });
    } catch {}
    return json(response, 503, { status: 'not_ready', service: 'books-inference' });
  }
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions')
    return json(response, 404, { error: { message: 'Unknown operation' } });
  if (!/^Bearer sk-[A-Za-z0-9_-]{16,512}$/.test(request.headers.authorization || ''))
    return json(response, 401, { error: { message: 'Gateway credential required' } });
  let bytes = 0;
  const chunks = [];
  let payload;
  try {
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > limit) return json(response, 413, { error: { message: 'Document request is too large' } });
      chunks.push(chunk);
    }
    payload = sanitize(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch {
    return json(response, 400, { error: { message: 'Invalid document request' } });
  }
  try {
    const result = await fetch(upstream + '/v1/chat/completions', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(14500),
      headers: {
        Authorization: request.headers.authorization, 'Content-Type': 'application/json',
        'x-litellm-tags': 'books,document-extraction',
      },
      body: JSON.stringify(payload),
    });
    if (!result.ok) {
      await result.body?.cancel();
      return json(response, result.status, { error: { message: 'Inference request failed' } });
    }
    const headers = { 'Content-Type': 'application/json' };
    for (const name of ['x-litellm-call-id', 'x-litellm-response-cost']) {
      const value = result.headers.get(name);
      if (value) headers[name] = value;
    }
    const body = await result.text();
    response.writeHead(result.status, headers);
    response.end(body);
  } catch {
    json(response, 502, { error: { message: 'Inference upstream unavailable' } });
  }
});
server.listen(Number(process.env.PORT || 4001), '0.0.0.0');
