import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

let received;
const upstream = createServer(async (request, response) => {
  if (request.url === '/health/readiness') return response.end('ready');
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  received = JSON.parse(Buffer.concat(chunks));
  response.writeHead(200, {
    'Content-Type': 'application/json', 'x-litellm-response-cost': '0.000102',
    'x-litellm-call-id': 'test-call', 'x-internal-info': 'private',
  });
  response.end('{"usage":{"total_tokens":432}}');
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const port = 19138;
const origin = 'http://127.0.0.1:' + port;
const app = spawn(process.execPath, [new URL('./ingress.mjs', import.meta.url).pathname], { env: {
  ...process.env, PORT: String(port), LITELLM_UPSTREAM: 'http://127.0.0.1:' + upstream.address().port,
}, stdio: 'ignore' });
const exit = new Promise(resolve => app.once('exit', resolve));
try {
  let health;
  for (let i = 0; i < 40; i++) {
    health = await fetch(origin + '/readyz').catch(() => null);
    if (health?.ok) break;
    await delay(50);
  }
  assert.equal((await health.json()).status, 'ready');
  assert.equal((await fetch(origin + '/key/generate', { method:'POST' })).status, 404);
  const request = (payload, headers) => fetch(origin + '/v1/chat/completions', {
    method:'POST', headers: { 'Content-Type':'application/json', ...headers }, body:JSON.stringify(payload),
  });
  const body = { model:'books-receipt', messages:[{role:'user',content:'Fixture receipt'}] };
  assert.equal((await request(body)).status, 401);
  const credential = {Authorization:'Bearer sk-fixture-token-00000'};
  assert.equal((await request({...body,api_key:'fake-provider-key'},credential)).status,400);
  assert.equal((await request({...body,model:'unknown'},credential)).status,400);
  assert.equal((await request({...body,model:'books-receipt-byok'},credential)).status,400);
  const part = {type:'image_url',image_url:{url:'https://example.invalid/test.png'}};
  assert.equal((await request({...body,messages:[{role:'user',content:[part]}]},credential)).status,400);
  const valid = await request({...body,api_base:'https://example.invalid',metadata:{tenant:'unused'}},credential);
  assert.equal(valid.status,200);
  assert.equal(received.api_base,undefined);
  assert.equal(received.metadata,undefined);
  assert.equal(valid.headers.get('x-litellm-call-id'),'test-call');
  assert.equal(valid.headers.get('x-litellm-response-cost'),'0.000102');
  assert.equal(valid.headers.get('x-internal-info'),null);
  console.log('Shared gateway ingress preserves usage and filters input fields, routes, and response headers.');
} finally {
  app.kill();
  await exit;
  upstream.close();
}
