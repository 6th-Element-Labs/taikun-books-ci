import type { Action } from '../contracts';

export const passwordActions = [
  'user.create',
  'user.resetPassword',
  'me.changePassword',
] as const;

export const credentialIssuanceActions = [
  'user.invite',
  'user.createToken',
  'me.tokens.create',
] as const;

export const passwordFields = ['password', 'currentPassword', 'newPassword'] as const;
export const issuedSecretFields = ['token', 'acceptUrl'] as const;

function withoutFields(value: Record<string, unknown>, fields: readonly string[]) {
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => !fields.includes(key)),
  );
}

export function auditRequest(
  action: Action,
  payload: Record<string, unknown>,
  requestHash: string,
) {
  if (passwordActions.some((kind) => kind === action)) {
    return withoutFields(payload, passwordFields);
  }
  if (action === 'migration.opening.post')
    return { ...withoutFields(payload, ['content']), requestHash };
  if (action === 'forecast.workbook.import' || action === 'forecast.workbook.save') {
    return {
      ...withoutFields(payload, ['contentBase64', 'snapshotJson']),
      requestHash,
    };
  }
  return payload;
}

export function storedResult(action: Action, result: unknown) {
  if (!credentialIssuanceActions.some((kind) => kind === action)) return result;
  if (result === null || typeof result !== 'object' || Array.isArray(result))
    return result;
  return {
    ...withoutFields(result as Record<string, unknown>, issuedSecretFields),
    secretDisclosed: false,
  };
}
