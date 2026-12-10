import { randomBytes } from 'node:crypto';
import type { Request, Response } from 'express';

const SCHEMA = 'fleet.application.readiness.v1';
const INTERVAL_MS = 15_000;

function traceContext(header: string | undefined) {
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(header ?? '');
  if (match && !/^0+$/.test(match[1]) && !/^0+$/.test(match[2])) {
    return {
      trace: match[1],
      upstream: match[2],
      sampled: Boolean(parseInt(match[3], 16) & 1),
    };
  }
  return { trace: randomBytes(16).toString('hex'), upstream: null, sampled: true };
}

function clock() {
  const elapsed = process.hrtime.bigint();
  const started = BigInt(Date.now()) * 1_000_000n;
  return {
    start: started.toString(),
    end: () => (started + process.hrtime.bigint() - elapsed).toString(),
  };
}

// Only the scheduled read emits evidence. Concurrent probes share the same bounded read.
export function traceReadiness(
  probe: () => Promise<boolean>,
  output: (line: string) => void,
) {
  let next = 0;
  let result = Promise.resolve(true);
  return async (req: Request, res: Response) => {
    const now = performance.now();
    if (now >= next) {
      next = now + INTERVAL_MS;
      const context = traceContext(req.get('traceparent'));
      const server = randomBytes(8).toString('hex');
      const database = randomBytes(8).toString('hex');
      const requestTime = clock();
      const queryTime = clock();
      result = Promise.resolve()
        .then(probe)
        .catch(() => false)
        .then((ok) => {
          const end = queryTime.end();
          if (context.sampled) {
            output(
              JSON.stringify({
                schema: SCHEMA,
                trace: context.trace,
                upstream: context.upstream,
                server,
                database,
                requestStart: requestTime.start,
                queryStart: queryTime.start,
                end,
                status: ok ? 200 : 503,
              }),
            );
          }
          return ok;
        });
      if (context.sampled) res.set('X-Trace-Id', context.trace);
    }
    return result;
  };
}
