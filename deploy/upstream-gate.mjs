import { createConnection, createServer } from 'node:net';

const host = '127.0.0.1';
const [listenPort = '8141', upstreamPort = '8140'] = process.argv.slice(2);
const waitMilliseconds = 45_000;
const retryMilliseconds = 150;

const server = createServer({ pauseOnConnect: true }, (client) => {
  const deadline = performance.now() + waitMilliseconds;
  let upstream;
  let retry;
  client.on('close', () => {
    clearTimeout(retry);
    upstream?.destroy();
  });
  client.on('error', () => client.destroy());

  function dial() {
    if (client.destroyed) return;
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      client.destroy();
      return;
    }

    let connected = false;
    upstream = createConnection({ host, port: Number(upstreamPort) });
    upstream.setTimeout(Math.min(remaining, 1_000), () => {
      upstream.destroy(new Error('Books upstream dial timed out'));
    });
    upstream.once('error', () => {
      if (connected) {
        client.destroy();
      } else if (!client.destroyed) {
        retry = setTimeout(dial, retryMilliseconds);
      }
    });
    upstream.once('connect', () => {
      connected = true;
      upstream.setTimeout(0);
      // The paused socket has sent no bytes upstream before this connection.
      client.pipe(upstream).pipe(client);
    });
  }

  dial();
});

server.maxConnections = 128;
server.listen(Number(listenPort), host);
