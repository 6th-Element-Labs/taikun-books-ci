import express, { Request, Response, NextFunction } from 'express';
import path from 'node:path';
import {
  AccountingEngine,
  Action,
  actions,
  AppError,
  classifyError,
  executionContext,
  newRequestId,
  writeActions,
} from './contracts';
import { Authentication } from './auth';
import { buildPublicContract } from './capabilities';
import type { Actor } from './contracts';
import { handleMcp } from './mcp';
import type { PasswordResetMail } from './smtp';
import { traceReadiness } from './readiness-trace';
import { aiStatusFromEnv, type ManagedAi } from './managed-ai';

type RequestWithId = Request & { requestId: string };
export interface ApplicationOptions {
  engine: AccountingEngine;
  authFile: string;
  companyId?: string;
  webDir: string;
  origin: string;
  revision?: string;
  readinessEvidence?: (line: string) => void;
  allowedLoginDomains?: string[];
  allowPublicSignup?: boolean;
  managedAi?: ManagedAi;
  sendPasswordReset?: (message: PasswordResetMail) => Promise<void>;
}
export function createApplication(options: ApplicationOptions) {
  const app = express();
  const auth = new Authentication(options.authFile, options.companyId);
  const loginDomains = new Set((options.allowedLoginDomains || []).map((domain) => domain.trim().toLowerCase()).filter(Boolean));
  const publicSignup = options.allowPublicSignup === true && loginDomains.size === 0;
  function allowedEmail(actor: Actor) {
    const email = actor.loginEmail?.trim().toLowerCase() || '';
    const parts = email.split('@');
    return parts.length === 2 && Boolean(parts[0]) && loginDomains.has(parts[1]);
  }
  function canSignIn(actor: Actor) {
    return !loginDomains.size || (actor.kind === 'human' && allowedEmail(actor) && actor.emailVerified);
  }
  function startHumanSession(actor: Actor, remember = false) {
    if (!canSignIn(actor))
      throw new AppError(403, 'sign_in_restricted', 'Sign in with an approved and verified work email');
    return auth.startSession(actor, `session:${actor.id}:${actor.authVersion || ''}`, remember);
  }
  auth.setDirectory(async (tokenHash) => {
    const result = await options.engine.lookupToken(tokenHash);
    if (tokenHash.startsWith('session:') && result && typeof result === 'object' && !canSignIn(result))
      return 'revoked';
    return result;
  });
  options.engine.setAuthorize?.((context) => auth.assertActive(context.tokenHash));
  const expected = new URL(options.origin);
  const cookieOptions = {
    httpOnly: true,
    sameSite: 'strict' as const,
    secure: expected.protocol === 'https:',
    maxAge: 12 * 60 * 60 * 1000,
    path: '/',
  };
  function setSession(res: Response, session: string, maxAge = cookieOptions.maxAge) {
    res.cookie('books_session', session, { ...cookieOptions, maxAge });
  }
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.use((req, res, next) => {
    const requestId = newRequestId();
    (req as RequestWithId).requestId = requestId;
    res.set({
      'X-Request-Id': requestId,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    });
    if (req.headers.host !== expected.host)
      return next(new AppError(403, 'invalid_host', 'Host is not allowed'));
    if (req.headers.origin && req.headers.origin !== expected.origin)
      return next(new AppError(403, 'invalid_origin', 'Origin is not allowed'));
    if (req.path.startsWith('/api/') || req.path === '/mcp')
      res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '8mb', strict: true }));
  app.get('/healthz', (_req, res) =>
    res.json({
      status: 'ok',
      service: 'taikun-books',
      revision: options.revision || 'development',
    }),
  );
  const readiness =
    options.readinessEvidence && options.engine.probeReadiness
      ? traceReadiness(
          () => options.engine.probeReadiness!(),
          options.readinessEvidence,
        )
      : undefined;
  app.get('/readyz', async (req, res) => {
    const health = options.engine.health();
    if (!health.ready || health.stopping || (readiness && !(await readiness(req, res))))
      return res.status(503).json({ status: 'not_ready' });
    res.json({ status: 'ready' });
  });
  const attempts = new Map<string, { count: number; until: number }>();
  function rateLimit(...keys: string[]) {
    const now = Date.now();
    for (const [key, value] of attempts) if (value.until < now) attempts.delete(key);
    for (const key of keys) {
      let attempt = attempts.get(key);
      if (!attempt || attempt.until < now) {
        attempt = { count: 0, until: now + 60000 };
        attempts.set(key, attempt);
      }
      if (++attempt.count > 10)
        throw new AppError(429, 'rate_limited', 'Wait one minute before trying again');
    }
  }
  async function publicUser(actor: { id: string; role: string; kind: string }) {
    const user = await options.engine.call(actor as never, 'me.get', {});
    return user && typeof user === 'object' ? user : actor;
  }
  app.get('/api/auth-policy', (_req, res) => { res.json({ publicSignup }); });
  app.post('/api/login', async (req, res, next) => {
    try {
      if (req.headers.origin !== expected.origin)
        throw new AppError(403, 'invalid_origin', 'Sign in from the application');
      const ip = req.socket.remoteAddress || 'local';
      const identity =
        (typeof req.body?.email === 'string' && req.body.email) ||
        (typeof req.body?.username === 'string' && req.body.username) ||
        '';
      rateLimit(`ip:${ip}`, `user:${identity.toLowerCase()}`);
      if (!identity || typeof req.body?.password !== 'string')
        throw new AppError(400, 'invalid_request', 'Enter your email and password');
      const actor = await options.engine.verifyPassword(identity, req.body.password);
      const remember = req.body?.remember === true || req.body?.remember_me === true;
      const started = startHumanSession(actor, remember);
      setSession(res, started.session, started.maxAge);
      res.json({ user: await publicUser(actor), csrf: started.csrf });
    } catch (e) {
      next(e);
    }
  });
  app.post('/api/signup', async (req, res, next) => {
    try {
      if (!publicSignup)
        throw new AppError(403, 'signup_closed', 'Ask a Books administrator for an account');
      if (req.headers.origin !== expected.origin)
        throw new AppError(403, 'invalid_origin', 'Create the account from the application');
      const ip = req.socket.remoteAddress || 'local';
      const email = typeof req.body?.email === 'string' ? req.body.email : '';
      rateLimit(`ip:${ip}`, `signup:${email.toLowerCase()}`);
      const actor = await options.engine.registerUser({
        email,
        displayName: typeof req.body?.displayName === 'string' ? req.body.displayName : '',
        password: typeof req.body?.password === 'string' ? req.body.password : '',
      });
      const started = startHumanSession(actor);
      setSession(res, started.session, started.maxAge);
      res.json({ user: await publicUser(actor), csrf: started.csrf });
    } catch (e) {
      next(e);
    }
  });
  app.post('/api/logout', (req, res, next) => {
    try {
      if (req.headers.origin !== expected.origin)
        throw new AppError(403, 'invalid_origin', 'Sign out from the application');
      auth.assertCsrf(req.headers.cookie, String(req.headers['x-csrf-token'] || ''));
      auth.logout(req.headers.cookie);
      res.clearCookie('books_session', { path: '/' });
      res.json({ signedOut: true });
    } catch (e) {
      next(e);
    }
  });
  app.get('/api/session', async (req, res, next) => {
    try {
      const resolved = await auth.resolveCookie(req.headers.cookie);
      res.json({ user: await publicUser(resolved.actor), csrf: resolved.csrf });
    } catch (e) {
      next(e);
    }
  });
  app.post('/api/me/password', async (req, res, next) => {
    try {
      if (req.headers.origin !== expected.origin)
        throw new AppError(403, 'invalid_origin', 'Change your password from the application');
      const resolved = await auth.resolveCookie(req.headers.cookie);
      auth.assertCsrf(req.headers.cookie, String(req.headers['x-csrf-token'] || ''));
      res.json(
        await options.engine.call(
          executionContext(
            resolved.actor,
            'http',
            (req as unknown as RequestWithId).requestId,
            resolved.tokenHash,
          ),
          'me.changePassword',
          {
            currentPassword: req.body?.currentPassword,
            newPassword: req.body?.newPassword,
            idempotencyKey: `me.password:${resolved.actor.id}:${Date.now()}`,
          },
        ),
      );
    } catch (e) {
      next(e);
    }
  });
  async function sendReset(email: string) {
    const challenge = await options.engine.requestPasswordReset(email, Boolean(options.sendPasswordReset));
    if (!challenge || !options.sendPasswordReset) return false;
    try {
      await options.sendPasswordReset({
        to: challenge.to,
        resetUrl: `${expected.origin}/#reset/${challenge.token}`,
        expires: challenge.expires,
      });
      return true;
    } catch {
      console.error('Books could not deliver a password reset email.');
      return false;
    }
  }
  app.post('/api/forgot-password', async (req, res, next) => {
    try {
      if (req.headers.origin !== expected.origin)
        throw new AppError(403, 'invalid_origin', 'Request the reset from the application');
      const ip = req.socket.remoteAddress || 'local';
      const email = typeof req.body?.email === 'string' ? req.body.email : '';
      rateLimit(`ip:${ip}`, `forgot:${email.trim().toLowerCase()}`);
      await sendReset(email);
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });
  app.post('/api/reset-password', async (req, res, next) => {
    try {
      if (req.headers.origin !== expected.origin)
        throw new AppError(403, 'invalid_origin', 'Reset the password from the application');
      const ip = req.socket.remoteAddress || 'local';
      rateLimit(`ip:${ip}`);
      const token = typeof req.body?.token === 'string' ? req.body.token : '';
      const password =
        typeof req.body?.password === 'string'
          ? req.body.password
          : typeof req.body?.new_password === 'string'
            ? req.body.new_password
            : '';
      const result = await options.engine.resetPasswordWithToken(token, password);
      auth.invalidateUser(result.id);
      res.json({ ok: true, success: true });
    } catch (e) {
      next(e);
    }
  });
  app.post('/api/invitations/accept', async (req, res, next) => {
    try {
      if (req.headers.origin !== expected.origin)
        throw new AppError(403, 'invalid_origin', 'Accept the invitation from the application');
      const ip = req.socket.remoteAddress || 'local';
      rateLimit(`ip:${ip}`);
      if (typeof req.body?.token !== 'string' || typeof req.body?.password !== 'string')
        throw new AppError(400, 'invalid_request', 'Enter the invitation token and a password');
      const actor = await options.engine.acceptInvitation(
        req.body.token,
        req.body.password,
        typeof req.body.displayName === 'string' ? req.body.displayName : undefined,
      );
      if (loginDomains.size && !canSignIn(actor)) {
        if (!allowedEmail(actor))
          throw new AppError(403, 'sign_in_restricted', 'Ask your Books administrator for an approved work account');
        const verificationSent = actor.loginEmail ? await sendReset(actor.loginEmail) : false;
        return res.json({ verificationRequired: true, verificationSent });
      }
      const started = startHumanSession(actor);
      setSession(res, started.session);
      res.json({ user: await publicUser(actor), csrf: started.csrf });
    } catch (e) {
      next(e);
    }
  });
  app.post('/api/v1/session', async (req, res, next) => {
    try {
      if (loginDomains.size)
        throw new AppError(403, 'sign_in_restricted', 'Use an approved work account to open a browser session');
      if (req.headers.origin !== expected.origin)
        throw new AppError(403, 'invalid_origin', 'Sign in from the application');
      const ip = req.socket.remoteAddress || 'local';
      rateLimit(`ip:${ip}`);
      if (typeof req.body?.token !== 'string' || req.body.token.length > 150)
        throw new AppError(400, 'invalid_request', 'Enter your access key');
      const { session, actor, csrf } = await auth.login(req.body.token);
      setSession(res, session);
      res.json({ actor, csrf });
    } catch (e) {
      next(e);
    }
  });
  app.delete('/api/v1/session', (req, res, next) => {
    if (req.headers.origin !== expected.origin)
      return next(new AppError(403, 'invalid_origin', 'Sign out from the application'));
    auth.logout(req.headers.cookie);
    res.clearCookie('books_session', { path: '/' });
    res.json({ signedOut: true });
  });
  async function authenticate(req: Request, action?: Action) {
    if (req.headers.authorization) return auth.resolveBearer(req.headers.authorization);
    if (req.method !== 'GET' && req.headers.origin !== expected.origin)
      throw new AppError(
        403,
        'invalid_origin',
        'Session operations require the application origin',
      );
    const resolved = await auth.resolveCookie(req.headers.cookie);
    if (action && writeActions.has(action))
      auth.assertCsrf(req.headers.cookie, String(req.headers['x-csrf-token'] || ''));
    return resolved;
  }
  async function aiAdministrator(req: Request) {
    const resolved = await auth.resolveCookie(req.headers.cookie);
    if (resolved.actor.kind !== 'human' || resolved.actor.role !== 'admin')
      throw new AppError(403, 'forbidden', 'Only a Books administrator can manage the AI key.');
    return resolved.actor;
  }
  app.get('/api/settings/ai', async (req, res, next) => {
    try {
      await aiAdministrator(req);
      res.json(options.managedAi?.status() ?? aiStatusFromEnv());
    } catch (error) {
      next(error);
    }
  });
  app.post('/api/settings/ai', async (req, res, next) => {
    try {
      const actor = await aiAdministrator(req);
      if (req.headers.origin !== expected.origin)
        throw new AppError(403, 'invalid_origin', 'Manage AI from the Books application.');
      auth.assertCsrf(req.headers.cookie, String(req.headers['x-csrf-token'] || ''));
      rateLimit('ai:' + actor.id);
      if (!options.managedAi)
        throw new AppError(409, 'ai_managed_externally', 'This Books instance does not manage its AI key in the browser.');
      const { operation, version, key } = req.body || {};
      if (operation === 'test') return res.json(await options.managedAi.check());
      if (typeof version !== 'string' || version.length > 64)
        throw new AppError(400, 'invalid_request', 'Refresh the AI settings and try again.');
      if (operation === 'save') return res.json(await options.managedAi.connect(version, key));
      if (operation === 'disconnect') return res.json(await options.managedAi.disconnect(version));
      throw new AppError(400, 'invalid_request', 'Choose a supported AI settings operation.');
    } catch (error) {
      next(error);
    }
  });
  app.get('/api/v1/contract', async (req, res, next) => {
    try {
      res.json(buildPublicContract((await authenticate(req)).actor));
    } catch (e) {
      next(e);
    }
  });
  app.post('/api/v1/operations/:action', async (req, res, next) => {
    try {
      const action = String(req.params.action) as Action;
      const { actor, tokenHash } = await authenticate(req, action);
      if (!actions.includes(action))
        throw new AppError(404, 'action_unknown', 'Unknown operation');
      res.json(
        await options.engine.call(
          executionContext(
            actor,
            'http',
            (req as unknown as RequestWithId).requestId,
            tokenHash,
          ),
          action,
          req.body,
        ),
      );
    } catch (e) {
      next(e);
    }
  });
  app.post('/mcp', async (req, res, next) => {
    try {
      const resolved = await auth.resolveBearer(req.headers.authorization);
      await handleMcp(
        req,
        res,
        options.engine,
        executionContext(
          resolved.actor,
          'mcp',
          (req as unknown as RequestWithId).requestId,
          resolved.tokenHash,
        ),
      );
    } catch (e) {
      next(e);
    }
  });
  app.all('/mcp', (req, res) => {
    const requestId =
      (req as RequestWithId).requestId ||
      String(res.getHeader('X-Request-Id') || newRequestId());
    const classified = classifyError(
      new AppError(405, 'method_not_allowed', 'Use MCP Streamable HTTP POST'),
      requestId,
    );
    res.set('X-Request-Id', classified.body.error.requestId);
    res.status(classified.status).json(classified.body);
  });
  app.use(
    '/vendor',
    express.static(path.join(options.webDir, 'vendor'), {
      index: false,
      dotfiles: 'deny',
      maxAge: 0,
    }),
  );
  app.use(
    '/static/planning-sheet',
    express.static(path.join(options.webDir, '..', 'dist', 'planning-sheet'), {
      index: false,
      dotfiles: 'deny',
      maxAge: 0,
    }),
  );
  app.use(
    '/static',
    express.static(options.webDir, { index: false, dotfiles: 'deny', maxAge: 0 }),
  );
  app.get('/', (_req, res) => res.sendFile('index.html', { root: options.webDir }));
  app.use((_req, _res, next) =>
    next(new AppError(404, 'not_found', 'This page or operation does not exist')),
  );
  app.use(
    (
      error: Error & { statusCode?: number; status?: number; code?: string },
      req: Request,
      res: Response,
      _next: NextFunction,
    ) => {
      const requestId =
        (req as RequestWithId).requestId ||
        String(res.getHeader('X-Request-Id') || newRequestId());
      const classified = classifyError(error, requestId);
      res.set('X-Request-Id', classified.body.error.requestId);
      if (classified.body.error.code === 'internal_error')
        console.error(
          'Accounting request failed:',
          error.name,
          classified.body.error.requestId,
        );
      res.status(classified.status).json(classified.body);
    },
  );
  return app;
}
