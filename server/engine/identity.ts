import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Knex } from 'knex';
import {
  Actor,
  AppError,
  Group,
  Role,
  groupsFromRole,
  normalizeGroups,
  roleFromGroups,
} from '../contracts';
import {
  MIN_PASSWORD_LENGTH,
  USERNAME_PATTERN,
  hashPassword,
  normalizeUsername,
  verifyPassword,
} from '../identity';

export type PublicUser = {
  id: string;
  email: string;
  emailVerified: boolean;
  displayName: string;
  role: Role;
  groups: Group[];
  disabled: boolean;
  lastLogin: string;
  created: string;
};

export type TokenLookup = Actor | 'disabled' | 'revoked' | null;

type UserRow = {
  id: string;
  email: string | null;
  emailVerifiedAt?: string | null;
  authVersion?: string | null;
  displayName: string;
  role: Role;
  groups?: string | null;
  passwordHash: string;
  disabled: number;
  lastLogin?: string | null;
  created: string;
};

type TokenRow = {
  id: string;
  userId: string;
  label: string;
  tokenHash: string;
  role: Role;
  kind: 'human' | 'agent';
  created: string;
  revoked: string;
};

type InvitationRow = {
  id: string;
  email: string;
  username: string;
  role: Role;
  tokenHash: string;
  expires: string;
  acceptedAt: string;
  invitedBy: string;
  created: string;
};

const RANK: Record<Role, number> = {
  submitter: 0,
  reader: 1,
  bookkeeper: 2,
  admin: 3,
};

const roles = new Set<Role>(['submitter', 'reader', 'bookkeeper', 'admin']);

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function assertUsername(value: string): string {
  const id = normalizeUsername(value);
  if (!USERNAME_PATTERN.test(id))
    throw new AppError(400, 'invalid_request', 'Use a valid username');
  return id;
}

function assertPassword(password: unknown): string {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH)
    throw new AppError(
      400,
      'invalid_request',
      `Password must be at least ${MIN_PASSWORD_LENGTH} characters`,
    );
  if (password.length > 128)
    throw new AppError(400, 'invalid_request', 'Password is too long');
  return password;
}

function assertRole(value: unknown): Role {
  if (typeof value !== 'string' || !roles.has(value as Role))
    throw new AppError(400, 'invalid_request', 'Use a valid role');
  return value as Role;
}

function assertRoleAtMost(actorRole: Role, target: Role) {
  if (RANK[target] > RANK[actorRole])
    throw new AppError(
      403,
      'forbidden',
      'Your role does not permit this operation',
    );
}

function groupsOf(row: UserRow): Group[] {
  return normalizeGroups(row.groups, row.role);
}

function userIsAdmin(row: UserRow): boolean {
  return groupsOf(row).includes('admin') || row.role === 'admin';
}

function publicUser(row: UserRow): PublicUser {
  const groups = groupsOf(row);
  return {
    id: row.id,
    email: row.email || '',
    emailVerified: Boolean(row.emailVerifiedAt),
    displayName: row.displayName,
    role: row.role,
    groups,
    disabled: Boolean(row.disabled),
    lastLogin: row.lastLogin || '',
    created: row.created,
  };
}

function actorFromUser(row: UserRow, companyId: string): Actor {
  const groups = groupsOf(row);
  return {
    id: row.id,
    role: row.role,
    kind: 'human',
    companyId,
    groups,
    loginEmail: row.email || '',
    emailVerified: Boolean(row.emailVerifiedAt),
    authVersion: row.authVersion || '',
  };
}

function actorFromToken(user: UserRow, token: TokenRow, companyId: string): Actor {
  const migrated = token.label.startsWith('migrated:')
    ? token.label.slice('migrated:'.length)
    : '';
  const role = RANK[token.role] <= RANK[user.role] ? token.role : user.role;
  return {
    id: migrated || user.id,
    role,
    kind: token.kind,
    companyId,
    groups: groupsFromRole(role),
  };
}

async function getUser(db: Knex, id: string): Promise<UserRow | undefined> {
  return (await db('TBUser').where({ id }).first()) as UserRow | undefined;
}

async function activeAdminCount(db: Knex) {
  const rows = (await db('TBUser').where({ disabled: 0 })) as UserRow[];
  return rows.filter(userIsAdmin).length;
}

async function protectLastAdmin(
  db: Knex,
  user: UserRow,
  nextRole?: Role,
  disable = false,
  nextGroups?: Group[],
) {
  if (!userIsAdmin(user) || user.disabled) return;
  const staysAdmin =
    !disable &&
    ((nextGroups && nextGroups.includes('admin')) ||
      (!nextGroups && nextRole === 'admin'));
  if (staysAdmin) return;
  if ((await activeAdminCount(db)) <= 1)
    throw new AppError(409, 'last_admin', 'The last admin cannot be disabled');
}

export async function lookupToken(db: Knex, tokenHash: string, companyId = 'taikun'): Promise<TokenLookup> {
  if (tokenHash.startsWith('session:')) {
    const [, id, version = ''] = tokenHash.split(':');
    const user = await getUser(db, id);
    if (!user) return null;
    if ((user.authVersion || '') !== version) return 'revoked';
    if (user.disabled) return 'disabled';
    return actorFromUser(user, companyId);
  }
  const token = (await db('TBUserToken').where({ tokenHash }).first()) as
    | TokenRow
    | undefined;
  if (!token) return null;
  if (token.revoked) return 'revoked';
  const user = await getUser(db, token.userId);
  if (!user) return null;
  if (user.disabled) return 'disabled';
  return actorFromToken(user, token, companyId);
}

async function findUserByLogin(db: Knex, identity: string): Promise<UserRow | undefined> {
  const value = identity.trim().toLowerCase();
  if (!value) return undefined;
  if (value.includes('@'))
    return (await db('TBUser').where({ email: value }).first()) as UserRow | undefined;
  if (!USERNAME_PATTERN.test(value)) return undefined;
  return getUser(db, value);
}

export async function verifyUserPassword(
  db: Knex,
  username: string,
  password: string,
  companyId = 'taikun',
): Promise<Actor> {
  const user = await findUserByLogin(db, username);
  if (!user || user.disabled || !user.passwordHash || !verifyPassword(password, user.passwordHash))
    throw new AppError(401, 'unauthorized', 'That username or password is not correct');
  await db('TBUser').where({ id: user.id }).update({ lastLogin: new Date().toISOString() });
  return actorFromUser(user, companyId);
}

export async function registerPublicUser(
  db: Knex,
  input: { email: string; displayName: string; password: unknown },
  companyId = 'taikun',
): Promise<Actor> {
  const email = String(input.email || '')
    .trim()
    .toLowerCase();
  if (!email || !email.includes('@'))
    throw new AppError(400, 'invalid_request', 'Enter a valid email');
  const displayName = String(input.displayName || '').trim();
  if (displayName.length < 2)
    throw new AppError(400, 'invalid_request', 'Enter your full name');
  const password = assertPassword(input.password);
  const taken = await db('TBUser').where({ email }).first();
  if (taken)
    throw new AppError(409, 'already_exists', 'A user with this email already exists');
  let base = email
    .split('@')[0]
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '');
  if (!base || !USERNAME_PATTERN.test(base)) base = 'user';
  let username = base;
  let n = 2;
  while (await getUser(db, username)) {
    username = `${base}-${n}`;
    n += 1;
    if (n > 1000)
      throw new AppError(409, 'already_exists', 'A user with this email already exists');
  }
  const now = new Date().toISOString();
  await db('TBUser').insert({
    id: username,
    email,
    displayName,
    role: 'submitter',
    groups: JSON.stringify(['receipts']),
    passwordHash: hashPassword(password),
    disabled: 0,
    created: now,
  });
  return actorFromUser((await getUser(db, username))!, companyId);
}

export async function ensureOwnerUser(db: Knex) {
  if (await getUser(db, 'owner')) return;
  await db('TBUser').insert({
    id: 'owner',
    email: null,
    displayName: 'Owner',
    role: 'admin',
    groups: JSON.stringify(['admin'] satisfies Group[]),
    passwordHash: '',
    disabled: 0,
    created: new Date().toISOString(),
  });
}

export async function importAuthRegistry(db: Knex, authFile: string, companyId = 'taikun') {
  await ensureOwnerUser(db);
  let principals: Array<{
    id: string;
    role: Role;
    kind: 'human' | 'agent';
    tokenHash: string;
    companyId?: string;
    created?: string;
    revokedAt?: string;
  }> = [];
  try {
    const parsed = JSON.parse(await readFile(authFile, 'utf8')) as {
      principals?: Array<{
        id: string;
        role: Role;
        kind: 'human' | 'agent';
        tokenHash: string;
        companyId?: string;
        created?: string;
        revokedAt?: string;
      }>;
    };
    principals = parsed.principals || [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const now = new Date().toISOString();
  for (const principal of principals) {
    if (!principal.tokenHash) continue;
    if ((principal.companyId || 'taikun') !== companyId)
      throw new AppError(503, 'recovery_required', 'Authentication registry belongs to another Books company');
    const existing = await db('TBUserToken').where({ tokenHash: principal.tokenHash }).first();
    if (existing) continue;
    await db('TBUserToken').insert({
      id: randomUUID(),
      userId: 'owner',
      label: `migrated:${principal.id}`,
      tokenHash: principal.tokenHash,
      role: principal.role,
      kind: principal.kind,
      created: principal.created || now,
      revoked: principal.revokedAt || '',
    });
  }
}

export async function acceptInvitation(
  db: Knex,
  token: string,
  password: string,
  displayName?: string,
  companyId = 'taikun',
): Promise<Actor> {
  const secret = assertPassword(password);
  const invitation = (await db('TBInvitation')
    .where({ tokenHash: digest(token) })
    .first()) as InvitationRow | undefined;
  if (
    !invitation ||
    invitation.acceptedAt ||
    Date.parse(invitation.expires) <= Date.now()
  )
    throw new AppError(400, 'invalid_request', 'This invitation is invalid or expired');
  if (await getUser(db, invitation.username))
    throw new AppError(409, 'already_exists', 'A user with this username already exists');
  const now = new Date().toISOString();
  await db.transaction(async (trx) => {
    await trx('TBUser').insert({
      id: invitation.username,
      email: invitation.email,
      displayName: displayName?.trim() || invitation.username,
      role: invitation.role,
      groups: JSON.stringify(groupsFromRole(invitation.role)),
      passwordHash: hashPassword(secret),
      disabled: 0,
      created: now,
    });
    await trx('TBInvitation').where({ id: invitation.id }).update({ acceptedAt: now });
  });
  const user = await getUser(db, invitation.username);
  if (!user) throw new AppError(500, 'internal_error', 'The invited user was not created');
  return actorFromUser(user, companyId);
}

const RESET_TTL_MS = 60 * 60 * 1000;

function assertEmail(value: unknown): string {
  const email = String(value || '')
    .trim()
    .toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200)
    throw new AppError(400, 'invalid_request', 'Enter a valid email');
  return email;
}

export async function requestPasswordReset(
  db: Knex,
  email: unknown,
  deliver: boolean,
): Promise<{ to: string; token: string; expires: string } | null> {
  const to = assertEmail(email);
  const user = (await db('TBUser').where({ email: to }).first()) as UserRow | undefined;
  if (!user || user.disabled || !deliver) return null;
  const token = randomBytes(32).toString('base64url');
  const now = new Date();
  const expires = new Date(now.getTime() + RESET_TTL_MS).toISOString();
  await db.transaction(async (trx) => {
    await trx('TBPasswordReset')
      .where({ userId: user.id, usedAt: '' })
      .update({ usedAt: now.toISOString() });
    await trx('TBPasswordReset').insert({
      id: randomUUID(),
      userId: user.id,
      tokenHash: digest(token),
      requestedEmail: to,
      expires,
      usedAt: '',
      created: now.toISOString(),
    });
  });
  return { to, token, expires };
}

export async function resetPasswordWithToken(
  db: Knex,
  token: unknown,
  password: unknown,
): Promise<{ id: string }> {
  const secret = assertPassword(password);
  if (typeof token !== 'string' || token.length < 20 || token.length > 200)
    throw new AppError(400, 'invalid_request', 'This reset link is invalid or has expired');
  const row = (await db('TBPasswordReset').where({ tokenHash: digest(token) }).first()) as
    | { id: string; userId: string; expires: string; usedAt: string; requestedEmail?: string }
    | undefined;
  if (!row || row.usedAt || Date.parse(row.expires) <= Date.now())
    throw new AppError(400, 'invalid_request', 'This reset link is invalid or has expired');
  const user = await getUser(db, row.userId);
  if (!user || user.disabled)
    throw new AppError(400, 'invalid_request', 'This reset link is invalid or has expired');
  const now = new Date().toISOString();
  await db.transaction(async (trx) => {
    const current = (await trx('TBPasswordReset').where({ id: row.id }).first()) as
      | { usedAt: string; expires: string; requestedEmail?: string }
      | undefined;
    if (!current || current.usedAt || Date.parse(current.expires) <= Date.now())
      throw new AppError(400, 'invalid_request', 'This reset link is invalid or has expired');
    const target = await getUser(trx, row.userId);
    if (!target || target.disabled || (current.requestedEmail && target.email !== current.requestedEmail))
      throw new AppError(400, 'invalid_request', 'This reset link is invalid or has expired');
    await trx('TBUser').where({ id: user.id }).update({
      passwordHash: hashPassword(secret), authVersion: randomUUID(),
      ...(current.requestedEmail ? { emailVerifiedAt: now } : {}),
    });
    await trx('TBPasswordReset').where({ userId: user.id, usedAt: '' }).update({ usedAt: now });
  });
  return { id: user.id };
}

export async function dispatchIdentity(
  db: Knex,
  actor: Actor,
  action: string,
  payload: Record<string, unknown>,
): Promise<unknown> {
  const now = new Date().toISOString();
  if (action === 'user.list') {
    const rows = (await db('TBUser').orderBy('id')) as UserRow[];
    return { users: rows.map(publicUser) };
  }
  if (action === 'user.get') {
    const user = await getUser(db, assertUsername(String(payload.id || '')));
    if (!user) throw new AppError(404, 'not_found', 'No user exists with this username');
    return publicUser(user);
  }
  if (action === 'user.create') {
    const username = assertUsername(String(payload.username || ''));
    const groups = normalizeGroups(payload.groups);
    const role = roleFromGroups(groups);
    assertRoleAtMost(actor.role, role);
    if (await getUser(db, username))
      throw new AppError(409, 'already_exists', 'A user with this username already exists');
    const email = String(payload.email || '')
      .trim()
      .toLowerCase();
    if (!email || !email.includes('@'))
      throw new AppError(400, 'invalid_request', 'Enter a valid email');
    const taken = await db('TBUser').where({ email }).first();
    if (taken)
      throw new AppError(409, 'already_exists', 'A user with this email already exists');
    const password = assertPassword(payload.password);
    await db('TBUser').insert({
      id: username,
      email,
      displayName: String(payload.displayName || username).trim() || username,
      role,
      groups: JSON.stringify(groups),
      passwordHash: hashPassword(password),
      disabled: 0,
      created: now,
    });
    return publicUser((await getUser(db, username))!);
  }
  if (action === 'user.invite') {
    const username = assertUsername(String(payload.username || ''));
    const role = assertRole(payload.role);
    assertRoleAtMost(actor.role, role);
    if (await getUser(db, username))
      throw new AppError(409, 'already_exists', 'A user with this username already exists');
    const email = String(payload.email || '')
      .trim()
      .toLowerCase();
    if (!email || !email.includes('@'))
      throw new AppError(400, 'invalid_request', 'Enter a valid email');
    const taken = await db('TBUser').where({ email }).first();
    if (taken)
      throw new AppError(409, 'already_exists', 'A user with this email already exists');
    const token = randomBytes(32).toString('base64url');
    const expires =
      typeof payload.expiresAt === 'string' && payload.expiresAt
        ? payload.expiresAt
        : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const id = randomUUID();
    await db('TBInvitation').insert({
      id,
      email,
      username,
      role,
      tokenHash: digest(token),
      expires,
      acceptedAt: '',
      invitedBy: actor.id,
      created: now,
    });
    return {
      id,
      email,
      username,
      role,
      token,
      acceptUrl: `/#accept/${token}`,
      expires,
    };
  }
  if (action === 'user.update') {
    const user = await getUser(db, assertUsername(String(payload.id || '')));
    if (!user) throw new AppError(404, 'not_found', 'No user exists with this username');
    const next: Partial<UserRow> = {};
    if (payload.email !== undefined) {
      const email = String(payload.email || '')
        .trim()
        .toLowerCase();
      if (email) {
        const taken = (await db('TBUser').where({ email }).first()) as UserRow | undefined;
        if (taken && taken.id !== user.id)
          throw new AppError(409, 'already_exists', 'A user with this email already exists');
        next.email = email;
      } else {
        next.email = null as unknown as string;
      }
      if (next.email !== user.email) {
        next.emailVerifiedAt = null;
        next.authVersion = randomUUID();
        await db('TBPasswordReset').where({ userId: user.id, usedAt: '' }).update({ usedAt: now });
      }
    }
    if (payload.displayName !== undefined)
      next.displayName = String(payload.displayName || user.id).trim() || user.id;
    if (payload.groups !== undefined) {
      const groups = normalizeGroups(payload.groups);
      const role = roleFromGroups(groups);
      assertRoleAtMost(actor.role, role);
      await protectLastAdmin(db, user, role, false, groups);
      next.groups = JSON.stringify(groups);
      next.role = role;
    } else if (payload.role !== undefined) {
      const role = assertRole(payload.role);
      assertRoleAtMost(actor.role, role);
      await protectLastAdmin(db, user, role, false, groupsFromRole(role));
      next.role = role;
      next.groups = JSON.stringify(groupsFromRole(role));
    }
    if (payload.disabled !== undefined) {
      if (payload.disabled) await protectLastAdmin(db, user, undefined, true);
      next.disabled = payload.disabled ? 1 : 0;
    }
    if (Object.keys(next).length) await db('TBUser').where({ id: user.id }).update(next);
    return publicUser((await getUser(db, user.id))!);
  }
  if (action === 'user.disable') {
    const user = await getUser(db, assertUsername(String(payload.id || '')));
    if (!user) throw new AppError(404, 'not_found', 'No user exists with this username');
    await protectLastAdmin(db, user, undefined, true);
    await db('TBUser').where({ id: user.id }).update({ disabled: 1 });
    return publicUser({ ...user, disabled: 1 });
  }
  if (action === 'user.resetPassword') {
    const user = await getUser(db, assertUsername(String(payload.id || '')));
    if (!user) throw new AppError(404, 'not_found', 'No user exists with this username');
    await db('TBUser')
      .where({ id: user.id })
      .update({ passwordHash: hashPassword(assertPassword(payload.password)), authVersion: randomUUID() });
    return { id: user.id, reset: true };
  }
  if (action === 'user.createToken') {
    const user = await getUser(db, assertUsername(String(payload.id || '')));
    if (!user) throw new AppError(404, 'not_found', 'No user exists with this username');
    const label = String(payload.label || 'api-key').trim() || 'api-key';
    if (label.length > 80)
      throw new AppError(400, 'invalid_request', 'Token label is too long');
    const token = randomBytes(32).toString('base64url');
    const id = randomUUID();
    await db('TBUserToken').insert({
      id,
      userId: user.id,
      label,
      tokenHash: digest(token),
      role: user.role,
      kind: 'agent',
      created: now,
      revoked: '',
    });
    return { id, label, role: user.role, kind: 'agent', token };
  }
  if (action === 'me.get') {
    const user = await getUser(db, actor.id);
    if (user) return publicUser(user);
    return {
      id: actor.id,
      email: '',
      displayName: actor.id,
      role: actor.role,
      groups: normalizeGroups(actor.groups, actor.role),
      disabled: false,
      lastLogin: '',
      created: '',
    };
  }
  if (action === 'me.changePassword') {
    const user = await getUser(db, actor.id);
    if (!user) throw new AppError(404, 'not_found', 'No user exists with this username');
    if (
      !user.passwordHash ||
      !verifyPassword(String(payload.currentPassword || ''), user.passwordHash)
    )
      throw new AppError(401, 'unauthorized', 'That username or password is not correct');
    await db('TBUser')
      .where({ id: user.id })
      .update({ passwordHash: hashPassword(assertPassword(payload.newPassword)), authVersion: randomUUID() });
    return { id: user.id, changed: true };
  }
  if (action === 'me.tokens.list') {
    const rows = (await db('TBUserToken')
      .where({ userId: actor.id })
      .orderBy('created', 'desc')) as TokenRow[];
    return {
      tokens: rows.map((row) => ({
        id: row.id,
        label: row.label,
        role: row.role,
        kind: row.kind,
        created: row.created,
        revoked: row.revoked || '',
      })),
    };
  }
  if (action === 'me.tokens.create') {
    const user = await getUser(db, actor.id);
    if (!user) throw new AppError(404, 'not_found', 'No user exists with this username');
    const role = payload.role !== undefined ? assertRole(payload.role) : actor.role;
    assertRoleAtMost(user.role, role);
    assertRoleAtMost(actor.role, role);
    const label = String(payload.label || 'token').trim() || 'token';
    if (label.length > 80)
      throw new AppError(400, 'invalid_request', 'Token label is too long');
    const token = randomBytes(32).toString('base64url');
    const id = randomUUID();
    await db('TBUserToken').insert({
      id,
      userId: user.id,
      label,
      tokenHash: digest(token),
      role,
      kind: 'agent',
      created: now,
      revoked: '',
    });
    return { id, label, role, kind: 'agent', token };
  }
  if (action === 'me.tokens.revoke') {
    const id = String(payload.id || '');
    const token = (await db('TBUserToken').where({ id, userId: actor.id }).first()) as
      | TokenRow
      | undefined;
    if (!token) throw new AppError(404, 'not_found', 'No token exists with this id');
    if (!token.revoked) await db('TBUserToken').where({ id }).update({ revoked: now });
    return { id, revoked: true };
  }
  throw new AppError(404, 'action_unknown', 'Unknown operation');
}
