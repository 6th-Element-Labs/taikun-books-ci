import { createRequire } from 'node:module';
import { mkdtemp, readFile, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import ExcelJS from 'exceljs';
const require = createRequire(import.meta.url);
const { createEngine } = require('../../dist/engine.cjs');
const { createApplication } = require('../../dist/application.cjs');
const { randomBytes, createHash } = await import('node:crypto');
const { writeFile } = await import('node:fs/promises');
const dir = await mkdtemp(path.join(os.tmpdir(), 'books-browser-'));
const fixtureMessages = [];
const engine = await createEngine(path.join(dir, 'books.sqlite'), {
  mailbox: {
    configured: true,
    mailAddress: 'books@taikunai.com',
    async fetchUnseen() { return fixtureMessages.splice(0); },
    async restoreUnseen() {},
  },
});
const token = randomBytes(32).toString('hex');
await writeFile(
  path.join(dir, 'auth.json'),
  JSON.stringify({
    principals: [
      {
        id: 'browser:test',
        role: 'admin',
        kind: 'human',
        companyId: 'taikun',
        tokenHash: createHash('sha256').update(token).digest('hex'),
      },
    ],
  }),
  { mode: 0o600 },
);
await engine.call(
  { id: 'owner', role: 'admin', kind: 'human', companyId: 'taikun' },
  'user.resetPassword',
  {
    id: 'owner',
    password: 'browser-password-1',
    idempotencyKey: 'browser-owner-pw',
  },
);
await engine.call(
  { id: 'owner', role: 'admin', kind: 'human', companyId: 'taikun' },
  'user.create',
  {
    username: 'resetuser',
    email: 'reset@example.com',
    displayName: 'Reset User',
    password: 'old-password-1',
    groups: ['receipts'],
    idempotencyKey: 'browser-reset-user',
  },
);
const resets = [];
const origin = 'http://127.0.0.1:18150';
const server = await new Promise((resolve) => {
  const s = createApplication({
    engine,
    authFile: path.join(dir, 'auth.json'),
    webDir: path.resolve('web'),
    origin,
    allowPublicSignup: true,
    sendPasswordReset: async (message) => {
      resets.push(message);
    },
  }).listen(18150, '127.0.0.1', () => resolve(s));
});
let browser;
try {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.BOOKS_BROWSER_CHANNEL
      ? { channel: process.env.BOOKS_BROWSER_CHANNEL }
      : {}),
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(origin);
  await page.getByRole('heading', { name: 'Login to your account', exact: true }).waitFor();
  await page.getByRole('link', { name: 'I forgot password', exact: true }).click();
  await page.getByRole('heading', { name: 'Forgot password?', exact: true }).waitFor();
  await page.locator('#forgot-email').fill('reset@example.com');
  await page.getByRole('button', { name: 'Send Reset Link', exact: true }).click();
  await page.getByRole('heading', { name: 'Check your email', exact: true }).waitFor();
  assert.equal(resets.length, 1);
  const resetToken = resets[0].resetUrl.split('#reset/')[1];
  await page.goto(`${origin}/#reset/${resetToken}`);
  await page.getByRole('heading', { name: 'Reset password', exact: true }).waitFor();
  await page.locator('#reset-password').fill('new-password-1');
  await page.locator('#reset-confirm').fill('new-password-1');
  await page.getByRole('button', { name: 'Reset Password', exact: true }).click();
  await page.getByRole('heading', { name: 'Password reset', exact: true }).waitFor();
  await page.locator('#reset-signin').click();
  await page.getByRole('heading', { name: 'Login to your account', exact: true }).waitFor();
  await page.getByRole('link', { name: 'Sign up', exact: true }).click();
  await page.getByRole('heading', { name: 'Create your account', exact: true }).waitFor();
  await page.getByRole('link', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'Login to your account', exact: true }).waitFor();
  await page.locator('#login-email').fill('owner');
  await page.locator('#login-password').fill('browser-password-1');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'Set up your company books' }).waitFor();
  for (const [label, value] of [
    ['Company name', 'Test Company'],
    ['Account owner', 'Test Owner'],
    ['Email', 'test@example.com'],
    ['Primary bank account name', 'Test Bank'],
    ['Fiscal year starts', '2026-01-01'],
    ['Fiscal year ends', '2026-12-31'],
  ])
    await page.getByLabel(label, { exact: true }).fill(value);
  await page.getByRole('button', { name: 'Create company books' }).click();
  await page.getByRole('heading', { name: 'Your accounting workspace' }).waitFor();
  await page.getByRole('button', { name: 'Workspace', exact: true }).click();
  await page.getByRole('link', { name: 'Model Usage', exact: true }).click();
  await page.getByRole('heading', { name: 'Model Usage', exact: true }).waitFor();
  await page.getByRole('heading', { name: 'No model calls in this period' }).waitFor();
  await page.getByLabel('Date range').selectOption('7');
  await page.waitForURL('**/#model-usage/7');
  await page.goBack();
  await page.getByRole('heading', { name: 'Model Usage', exact: true }).waitFor();
  await page.goBack();
  await page.getByRole('heading', { name: 'Your accounting workspace' }).waitFor();

  await page.goto(origin + '/#settings');
  await page.getByText('Import opening balances', { exact: true }).click();
  await page.getByLabel('Opening balance date', { exact: true }).fill('2026-01-01');
  await page.getByLabel('Mapped trial balance CSV', { exact: true }).setInputFiles({
    name: 'fixture-opening.csv', mimeType: 'text/csv',
    buffer: Buffer.from('sourceAccount,account,debit,credit\nOpening AR,Accounts Receivable,5.00,\nOpening equity,Capital Stock,,5.00\n'),
  });
  await page.getByRole('button', { name: 'Preview balances', exact: true }).click();
  await page.getByText('Debits $5.00 · Credits $5.00', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Post opening balances', exact: true }).click();
  await page.getByRole('link', { name: 'Open posted balance journal', exact: true }).waitFor();
  await page.goto(origin + '/#reports/AgedReceivables');
  await page.getByRole('heading', { name: 'Accounts receivable aging', exact: true }).waitFor();
  await page.getByRole('cell', { name: 'Ledger total', exact: true }).waitFor();
  const openingActivity = page.getByRole('row').filter({ hasText: 'Accounts Receivable' });
  await openingActivity.getByRole('link').waitFor();
  await page.getByLabel('View', { exact: true }).selectOption('Summary');
  const summary = page.waitForResponse((response) => response.url().endsWith('/operations/report.run'));
  await page.getByRole('button', { name: 'Run report', exact: true }).click();
  const agingSummary = await (await summary).json();
  assert.equal(agingSummary.filterValues.view, 'Summary');
  assert.equal(agingSummary.reconciliation.unallocated, '5.00');
  const agingHead = page.locator('.books-report thead th');
  await agingHead.filter({ hasText: /^Unallocated$/ }).waitFor({ state: 'attached' });
  await agingHead.filter({ hasText: /^Document$/ }).waitFor({ state: 'detached' });
  await page.goto(origin + '/#overview');

  await page.getByRole('button', { name: 'Accounting', exact: true }).click();
  await page.getByRole('link', { name: 'Contacts', exact: true }).click();
  await page.getByRole('link', { name: 'New record', exact: true }).click();
  await page.getByLabel('Name', { exact: true }).fill('Browser Test Contact');
  await page.getByLabel('Email', { exact: true }).fill('contact@example.com');
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await page
    .getByRole('heading', { name: 'Browser Test Contact', exact: true })
    .waitFor();
  await page.getByLabel('Phone', { exact: true }).fill('+12025550103');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await page.getByText('Record saved.', { exact: true }).waitFor();
  await page.reload();
  await page
    .getByRole('heading', { name: 'Browser Test Contact', exact: true })
    .waitFor();
  assert.equal(
    await page.getByLabel('Phone', { exact: true }).inputValue(),
    '+12025550103',
  );
  for (const hash of [
    'overview',
    'records/Account',
    'reports',
    'reports/TrialBalance',
    'reports/ProfitAndLoss',
    'reports/BalanceSheet',
    'reports/GeneralLedger',
    'bank',
    'reconcile',
    'connections',
    'activity',
    'settings',
    'inbox',
    'receipts',
  ]) {
    await page.goto(origin + '/#' + hash);
    await page.locator('#content h1').waitFor();
    await page.waitForFunction(
      () =>
        document.querySelector('#content h1')?.textContent !==
        'Unable to load this view',
    );
    assert.equal(await page.locator('#content h1').count(), 1, hash + ' heading');
  }
  for (const name of ['TrialBalance', 'ProfitAndLoss', 'BalanceSheet', 'GeneralLedger']) {
    const initialRun = page.waitForResponse((response) =>
      response.url().endsWith('/operations/report.run'),
    );
    await page.goto(origin + '/#reports/' + name);
    let report = await (await initialRun).json();
    await page.getByRole('button', { name: 'Download CSV', exact: true }).waitFor();
    for (const checked of [undefined, true, false]) {
      if (checked !== undefined) {
        for (const input of await page.locator('.books-filters input[type="checkbox"]').all())
          await input.setChecked(checked);
        const rerun = page.waitForResponse((response) =>
          response.url().endsWith('/operations/report.run'),
        );
        await page.getByRole('button', { name: 'Run report', exact: true }).click();
        report = await (await rerun).json();
        await page.waitForFunction(() =>
          !document.querySelector('.books-filters button[type="submit"]').disabled,
        );
      }
      const exported = page.waitForResponse((response) =>
        response.url().endsWith('/operations/report.export'),
      );
      const downloading = page.waitForEvent('download');
      await page.getByRole('button', { name: 'Download CSV', exact: true }).click();
      const response = await exported;
      assert.equal(response.status(), 200, `${name} CSV export`);
      assert.deepEqual(response.request().postDataJSON().filters, report.filterValues);
      const download = await downloading;
      assert.equal(download.suggestedFilename(), name + '.csv');
      const csv = await response.json();
      assert.equal(await readFile(await download.path(), 'utf8'), csv.content);
      const cell = (value) => {
        let text = String(value ?? '');
        if (/^[=+@\t\r]/.test(text) || /^-\D/.test(text)) text = "'" + text;
        return '"' + text.replaceAll('"', '""') + '"';
      };
      assert.equal(csv.content, [
        report.columns.map((column) => cell(column.label || column.fieldname)).join(','),
        ...report.rows.map((row) => row.cells.map((item) => cell(item.value)).join(',')),
      ].join('\r\n') + '\r\n', `${name} download matches displayed report`);
    }
  }
  await page.goto(origin + '/#bank');
  await page.getByRole('heading', { name: 'For Review', exact: true }).waitFor();
  await page
    .getByRole('heading', { name: 'Owner-paid company cost', exact: true })
    .waitFor();
  await page.locator('#owner-paid-date').fill('2026-04-03');
  await page.locator('#owner-paid-amount').fill('40.00');
  await page.locator('#owner-paid-category').fill('Office Expenses');
  await page.locator('#owner-paid-payee').fill('Staples');
  await page.getByRole('button', { name: 'Record owner-paid company cost' }).click();
  await page.getByText('Owner-paid company cost recorded.', { exact: true }).waitFor();
  await page.goto(origin + '/#inbox');
  await page.getByRole('heading', { name: 'Inbox', exact: true }).waitFor();
  await page.goto(origin + '/#receipts');
  await page.getByRole('heading', { name: 'Receipts', exact: true }).waitFor();
  await page.getByText('No receipts or bills yet', { exact: true }).waitFor();
  await page.getByText('Receipt funding accounts', { exact: true }).click();
  await page.getByLabel('Company bank or cash').selectOption('Test Bank');
  await page.getByRole('button', { name: 'Save funding accounts', exact: true }).click();
  await page.getByText('Receipt funding accounts saved.', { exact: true }).waitFor();
  fixtureMessages.push({
    id: 'receipt-browser-fixture',
    raw: Buffer.from([
      'From: reset@example.com', 'To: books@taikunai.com', 'Subject: Office receipt',
      'Message-ID: <browser-receipt@example.com>', 'Content-Type: text/plain', '',
      'Vendor: Browser stationery', 'Date: 2026-09-22', 'Total: 62.20', 'Tax: 2.20',
      'Currency: USD', 'Paid with: company', 'Account: Office Expenses',
    ].join('\r\n')),
  });
  await engine.call({ id: 'owner', role: 'admin', kind: 'human', companyId: 'taikun' }, 'mail.poll', {
    idempotencyKey: 'browser-receipt-poll',
  });
  await page.reload();
  await page.getByText('Browser stationery', { exact: true }).waitFor();
  const submitterPage = await browser.newPage();
  try {
    await submitterPage.goto(origin + '/#receipts');
    await submitterPage.locator('#login-email').fill('reset@example.com');
    await submitterPage.locator('#login-password').fill('new-password-1');
    await submitterPage.getByRole('button', { name: 'Sign in', exact: true }).click();
    await submitterPage.getByText('Edit receipt', { exact: true }).click();
    await submitterPage.getByLabel('Vendor or supplier', { exact: true }).fill('Browser stationery corrected');
    assert.equal(await submitterPage.getByRole('button', { name: 'Save and preview' }).count(), 0);
    await submitterPage.getByRole('button', { name: 'Save changes', exact: true }).click();
    await submitterPage.getByRole('cell', { name: 'Browser stationery corrected', exact: true }).waitFor();
  } finally {
    await submitterPage.close();
  }
  await page.reload();
  await page.getByRole('cell', { name: 'Browser stationery corrected', exact: true }).waitFor();
  await page.getByText('Edit receipt', { exact: true }).click();
  await page.getByRole('button', { name: 'Save and preview', exact: true }).click();
  await page.getByRole('cell', { name: 'Test Bank', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Approve and post', exact: true }).click();
  await page.getByText('Receipt posted.', { exact: true }).waitFor();
  const intakeOwner = { id: 'owner', role: 'admin', kind: 'human', companyId: 'taikun' };
  const forwardedBill = (id, paymentStatus, attachment = 'Synthetic vendor terms') => ({
    id,
    raw: Buffer.from([
      'From: reset@example.com', 'To: books@taikunai.com', 'Subject: Fwd: Vendor invoice',
      `Message-ID: <${id}@example.com>`, 'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="bill-fixture"', '',
      '--bill-fixture', 'Content-Type: text/plain', '',
      'Vendor: Browser design vendor', 'Invoice date: 2026-02-15', 'Invoice number: DESIGN-147',
      'Due date: 2026-03-10', 'Total: 125.00', 'Currency: USD', 'Account: Office Expenses',
      `Payment status: ${paymentStatus}`, '',
      '--bill-fixture', 'Content-Type: text/plain',
      'Content-Disposition: attachment; filename="vendor-terms.txt"', '',
      attachment, '--bill-fixture--',
    ].join('\r\n')),
  });
  fixtureMessages.push(forwardedBill('bill-browser-fixture', 'unknown'));
  await engine.call(intakeOwner, 'mail.poll', { idempotencyKey: 'browser-forwarded-bill-poll' });
  const pendingBill = (await engine.call(intakeOwner, 'expense.draft.list', {})).records
    .find(({ vendor }) => vendor === 'Browser design vendor');
  assert.equal(pendingBill.documentKind, 'unknown');
  await assert.rejects(() => engine.call(intakeOwner, 'expense.draft.accept', {
    id: pendingBill.id, expectedUpdated: pendingBill.updated, idempotencyKey: 'browser-ambiguous-approval',
  }), /Confirm whether/);
  await page.reload();
  await page.getByText('Review payment status', { exact: true }).click();
  await page.getByLabel('Payment status', { exact: true }).selectOption('bill');
  assert.equal(await page.getByLabel('Vendor invoice number', { exact: true }).inputValue(), 'DESIGN-147');
  assert.equal(await page.getByLabel('Due date', { exact: true }).inputValue(), '2026-03-10');
  await page.getByRole('button', { name: 'Save and preview', exact: true }).click();
  await page.getByText('Approval will create this supplier.', { exact: true }).waitFor();
  await mkdir('.evidence', { recursive: true });
  await page.screenshot({ path: '.evidence/forwarded-bill-review.png', fullPage: true, animations: 'disabled' });
  await page.getByRole('button', { name: 'Approve and post bill', exact: true }).click();
  await page.getByText('Bill posted to Accounts Payable.', { exact: true }).waitFor();
  const billRow = page.getByRole('row').filter({ hasText: 'Browser design vendor' });
  const billLink = billRow.getByRole('link', { name: /^PINV-/ });
  await billLink.waitFor();
  const billName = await billLink.innerText();
  const aging = (asOf) => engine.call(intakeOwner, 'report.run', { report: 'AgedPayables', filters: { asOf } });
  const before = await aging('2026-02-28');
  assert.equal(before.reconciliation.ledgerTotal, '125.00');
  assert.ok(before.rows.some(({ cells }) => cells.some(({ record }) => record?.name === billName)));
  const { default: SQLite } = await import('better-sqlite3');
  const witness = new SQLite(path.join(dir, 'books.sqlite'), { readonly: true });
  try {
    const postings = witness.prepare(
      'SELECT account FROM AccountingLedgerEntry WHERE referenceType = ? AND referenceName = ?'
    ).all('PurchaseInvoice', billName);
    assert.deepEqual(postings.map(({ account }) => account).sort(), ['Accounts Payable', 'Office Expenses']);
  } finally {
    witness.close();
  }
  await billLink.click();
  await page.getByText('vendor-terms.txt', { exact: true }).waitFor();
  await page.getByRole('link', { name: 'Record payment', exact: true }).click();
  await page.getByLabel('Payment date', { exact: true }).fill('2026-03-01');
  await page.getByLabel('Paid from', { exact: true }).selectOption('Test Bank');
  await page.getByLabel('Payment method', { exact: true }).selectOption('Cash');
  const paymentResult = Promise.race([
    page.getByRole('button', { name: 'Post to ledger', exact: true }).waitFor().then(() => ''),
    page.locator('#notice.alert-danger').waitFor().then(() => page.locator('#notice').innerText()),
  ]);
  await page.getByRole('button', { name: 'Save payment draft', exact: true }).click();
  assert.equal(await paymentResult, '');
  await page.getByRole('button', { name: 'Post to ledger', exact: true }).click();
  await page.getByText('Record posted.', { exact: true }).waitFor();
  const paymentName = decodeURIComponent(new URL(page.url()).hash.split('/').at(-1));
  const importedPayment = await engine.call(intakeOwner, 'bank.import', {
    bankAccount: 'Test Bank', sourceLabel: 'Bill payment fixture', format: 'csv',
    content: 'date,amount,fitid,payee\n2026-03-01,-125.00,forwarded-bill-payment,Browser design vendor\n',
    idempotencyKey: 'browser-forwarded-bill-bank-line',
  });
  await engine.call(intakeOwner, 'bank.match', {
    name: importedPayment.result.lines[0].name, schema: 'Payment', documentName: paymentName,
    idempotencyKey: 'browser-forwarded-bill-bank-match',
  });
  const after = await aging('2026-03-31');
  assert.equal(after.reconciliation.ledgerTotal, '0.00');
  assert.equal(after.rows.some(({ cells }) => cells.some(({ record }) => record?.name === billName)), false);
  fixtureMessages.push(forwardedBill('bill-duplicate-fixture', 'unpaid', 'Resent with new terms attachment'));
  await engine.call(intakeOwner, 'mail.poll', { idempotencyKey: 'browser-duplicate-bill-poll' });
  const duplicate = (await engine.call(intakeOwner, 'expense.draft.list', {})).records
    .find(({ documentKind, postedName }) => documentKind === 'bill' && !postedName);
  assert.ok(duplicate);
  await assert.rejects(() => engine.call(intakeOwner, 'expense.draft.preview', { id: duplicate.id }), /already in Books/);
  await page.goto(origin + '/#receipts');
  await page.getByText('Routine bill approval rules', { exact: true }).click();
  await page.getByLabel('Existing supplier', { exact: true }).selectOption('Browser design vendor');
  await page.locator('details[open]').filter({ hasText: 'Routine bill approval rules' })
    .getByLabel('Expense account', { exact: true }).selectOption('Office Expenses');
  await page.getByLabel('Maximum per bill (USD)', { exact: true }).fill('150.00');
  await page.getByRole('button', { name: 'Save approval rule', exact: true }).click();
  await page.getByText('Approval rule saved.', { exact: true }).waitFor();
  const routineMail = forwardedBill('bill-browser-routine', 'unpaid', 'Synthetic routine bill evidence');
  routineMail.raw = Buffer.from(routineMail.raw.toString()
    .replace('DESIGN-147', 'DESIGN-148').replace('2026-02-15', '2026-02-27'));
  fixtureMessages.push(routineMail);
  await engine.call(intakeOwner, 'mail.poll', { idempotencyKey: 'browser-routine-poll' });
  await page.reload();
  await page.getByText('Approve routine bills', { exact: true }).click();
  await page.getByLabel('Approve Browser design vendor DESIGN-148', { exact: true }).check();
  await page.getByRole('button', { name: 'Post selected bills', exact: true }).click();
  await page.getByText('1 bill posted.', { exact: true }).waitFor();
  await page.goto(origin + '/#bank');
  await page.getByLabel('Statement bank account').selectOption('Test Bank');
  await page.getByLabel('Statement file (CSV, OFX or QFX)').setInputFiles({
    name: 'vendor-payment.csv', mimeType: 'text/csv',
    buffer: Buffer.from('date,amount,fitid,payee\n2026-03-12,-125.00,direct-bill-fixture,Browser design vendor\n'),
  });
  await page.getByRole('button', { name: 'Import statement', exact: true }).click();
  const matchingRow = page.getByRole('row').filter({ hasText: 'Browser design vendor' });
  await matchingRow.getByText('Match to bill', { exact: true }).click();
  const pick = matchingRow.getByLabel('Bill to match', { exact: true });
  const option = pick.locator('option').filter({ hasText: 'DESIGN-148' });
  await option.waitFor({ state: 'attached' });
  await pick.selectOption(await option.getAttribute('value'));
  await matchingRow.getByRole('button', { name: 'Record and match payment', exact: true }).click();
  await page.getByText('Bill payment recorded and matched.', { exact: true }).waitFor();
  assert.equal((await aging('2026-03-31')).reconciliation.ledgerTotal, '0.00');



  await page.goto(origin + '/#settings');
  await page.getByRole('heading', { name: 'Year-end close', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Workspace', exact: true }).click();
  await page.getByRole('link', { name: 'Users', exact: true }).click();
  await page.getByRole('heading', { name: 'User Management', exact: true }).waitFor();
  await page.getByRole('button', { name: 'New User', exact: true }).click();
  await page.getByRole('heading', { name: 'Create New User', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('heading', { name: 'Create New User', exact: true }).waitFor({ state: 'hidden' });
  await page.getByRole('link', { name: 'Planning', exact: true }).click();
  await page.getByRole('heading', { name: 'Planning', exact: true }).waitFor();
  await page.getByRole('link', { name: 'New plan', exact: true }).click();
  await page.getByLabel('Scenario name', { exact: true }).fill('Operating plan');
  await page.getByLabel('First month', { exact: true }).fill('2027-01');
  await page.getByLabel('Forecast months', { exact: true }).fill('3');
  await page.getByLabel('First-month revenue ($)', { exact: true }).fill('1000');
  await page.getByRole('button', { name: 'Create plan', exact: true }).click();
  await page.getByRole('heading', { name: 'Operating plan', exact: true }).waitFor();
  await page.getByText('Freeze as baseline', { exact: true }).click();
  await page.getByRole('button', { name: 'Freeze plan', exact: true }).click();
  await page.getByText('Monthly operating plan · Frozen baseline', { exact: true }).waitFor();
  await page.getByText('New what-if', { exact: true }).click();
  await page.getByLabel('What-if name', { exact: true }).fill('Early hire');
  await page.getByRole('button', { name: 'Copy scenario', exact: true }).click();
  await page.getByRole('heading', { name: 'Early hire', exact: true }).waitFor();
  await page.getByText('Assumptions', { exact: true }).click();
  await page.getByRole('button', { name: 'Add personnel', exact: true }).click();
  await page.getByLabel('Role', { exact: true }).fill('Engineer');
  await page.getByLabel('Personnel start month', { exact: true }).fill('2027-02');
  await page.getByLabel('Monthly cost per person ($)', { exact: true }).fill('200');
  await page.getByRole('button', { name: 'Save assumptions', exact: true }).click();
  await page.getByText('Assumptions saved.', { exact: true }).waitFor();
  await page.getByRole('link', { name: 'Compare with baseline', exact: true }).click();
  await page.getByRole('heading', { name: 'Compare scenarios', exact: true }).waitFor();
  const endingCash = page.getByRole('row').filter({ hasText: 'Ending cash' });
  assert.deepEqual(await endingCash.getByRole('cell').allTextContents(), ['$3,000.00', '$2,600.00', '-$400.00']);
  await page.reload();
  await page.getByRole('heading', { name: 'Monthly comparison', exact: true }).waitFor();
  assert.deepEqual(await endingCash.getByRole('cell').allTextContents(), ['$3,000.00', '$2,600.00', '-$400.00']);
  await page.goto(origin + '/#planning');
  const workbook = new ExcelJS.Workbook();
  const inputs = workbook.addWorksheet('Assumptions');
  inputs.getCell('A1').value = 5;
  inputs.getCell('B1').value = { formula: 'A1*2', result: 10 };
  inputs.getCell('D1').value = 'Operating plan';
  inputs.getCell('E1').value = 'Jan 2027';
  inputs.getCell('F1').value = 'Feb 2027';
  inputs.getCell('G1').value = 'Mar 2027';
  inputs.getCell('D2').value = 'Customers';
  inputs.getCell('D3').value = 'Revenue';
  for (const [column, offset] of [['E', 0], ['F', 1], ['G', 2]]) {
    inputs.getCell(column + '2').value = { formula: 'A1+' + offset, result: 5 + offset };
    inputs.getCell(column + '3').value = { formula: column + '2*1000', result: (5 + offset) * 1000 };
    inputs.getCell(column + '3').numFmt = '$#,##0';
  }
  workbook.addWorksheet('Forecast').getCell('A1').value = { formula: 'Assumptions!B1', result: 10 };
  const workbookBytes = Buffer.from(await workbook.xlsx.writeBuffer());
  await page.locator('#planning-workbook-files').setInputFiles([
    { name: 'Revenue workbook.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: workbookBytes },
    { name: 'Hiring workbook.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: workbookBytes },
  ]);
  await page.getByRole('link', { name: 'Hiring workbook', exact: true }).click();
  await page.getByRole('heading', { name: 'Hiring workbook', exact: true }).waitFor();
  await page.locator('.books-workbook-editor canvas[id^="univer-sheet-main-canvas"]').waitFor();
  await page.getByRole('link', { name: 'All spreadsheets', exact: true }).click();
  await page.getByRole('link', { name: 'Revenue workbook', exact: true }).click();
  await page.getByRole('heading', { name: 'Revenue workbook', exact: true }).waitFor();
  const sheet = page.locator('.books-workbook-editor');
  await sheet.locator('[data-u-comp="formula-bar"]').waitFor();
  await sheet.getByText('Forecast', { exact: true }).waitFor();
  const canvas = sheet.locator('canvas[id^="univer-sheet-main-canvas"]');
  await canvas.waitFor();
  const nameBox = sheet.locator('[data-u-comp="defined-name"] input');
  await canvas.dblclick({ position: { x: 266, y: 32 } });
  assert.equal(await nameBox.inputValue(), 'C1');
  await page.keyboard.insertText('=A1*3');
  await page.keyboard.press('Enter');
  await page.getByText('Version 1 · Unsaved changes', { exact: true }).waitFor({ timeout: 8000 });
  await page.getByRole('button', { name: 'Save spreadsheet', exact: true }).click();
  await page.getByText('Version 2 · Saved', { exact: true }).waitFor({ timeout: 10000 });
  const workbookId = new URL(page.url()).hash.split('/').at(-1);
  const workbookActor = { id: 'browser:planner', role: 'bookkeeper', kind: 'agent', companyId: 'taikun' };
  const authored = await engine.call(workbookActor, 'forecast.workbook.readCells', { id: workbookId, sheet: 'Assumptions', range: 'C1' });
  assert.deepEqual(authored.cells, [[{ cell: 'C1', formula: '=A1*3', value: 15 }]]);
  await engine.call(workbookActor, 'forecast.workbook.editCells', {
    id: workbookId, expectedVersion: 2, cells: [{ sheet: 'Assumptions', cell: 'A1', value: 8 }],
    idempotencyKey: 'browser-workbook-agent-edit',
  });
  await page.getByText('Version 3 · Saved', { exact: true }).waitFor({ timeout: 10000 });
  await canvas.waitFor();
  await sheet.locator('[data-u-comp="workbench-skeleton-content"]').waitFor({ state: 'hidden' });
  await mkdir('.evidence', { recursive: true });
  await page.screenshot({ path: '.evidence/planning-workbook.png', animations: 'disabled' });
  await canvas.dblclick({ position: { x: 90, y: 55 } });
  assert.equal(await nameBox.inputValue(), 'A2');
  await page.keyboard.insertText('21');
  await page.keyboard.press('Enter');
  await page.getByText('Version 3 · Unsaved changes', { exact: true }).waitFor();
  await engine.call(workbookActor, 'forecast.workbook.editCells', {
    id: workbookId, expectedVersion: 3, cells: [{ sheet: 'Assumptions', cell: 'A2', value: 34 }],
    idempotencyKey: 'browser-workbook-conflict',
  });
  await page.getByText('A newer version is available. Your edits are still open.', { exact: true }).waitFor({ timeout: 10000 });
  await page.getByRole('button', { name: 'Save spreadsheet', exact: true }).click();
  await page.getByText('The workbook has a newer saved version. Reload before saving.', { exact: true }).waitFor();
  await page.getByText('Version 3 · Unsaved changes', { exact: true }).waitFor();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Load latest version', exact: true }).click();
  await page.getByText('Version 4 · Saved', { exact: true }).waitFor({ timeout: 10000 });
  await page.getByRole('button', { name: 'Copy as what-if', exact: true }).click();
  await page.getByLabel('What-if name', { exact: true }).fill('Higher targets');
  await page.getByRole('button', { name: 'Copy spreadsheet', exact: true }).click();
  await page.getByRole('heading', { name: 'Higher targets', exact: true }).waitFor();
  const whatIfId = new URL(page.url()).hash.split('/').at(-1);
  await engine.call(workbookActor, 'forecast.workbook.editCells', {
    id: whatIfId, expectedVersion: 1, cells: [{ sheet: 'Assumptions', cell: 'A1', value: 10 }],
    idempotencyKey: 'browser-workbook-whatif-edit',
  });
  await page.getByText('Version 2 · Saved', { exact: true }).waitFor({ timeout: 10000 });
  await page.getByRole('link', { name: 'Review what-if', exact: true }).click();
  await page.getByRole('heading', { name: 'Review spreadsheet changes', exact: true }).waitFor();
  const recalculated = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'C1', exact: true }) });
  await recalculated.getByRole('cell', { name: '6', exact: true }).waitFor();
  await page.getByRole('link', { name: 'Actuals vs plan', exact: true }).click();
  await page.getByRole('link', { name: 'Set up ledger mapping', exact: true }).click();
  await page.getByLabel('First forecast month', { exact: true }).fill('2026-01');
  await page.getByLabel('Forecast months', { exact: true }).fill('3');
  await page.getByLabel('Planning line', { exact: true }).fill('Service revenue');
  await page.getByLabel('First monthly cell', { exact: true }).fill('E3');
  await page.getByLabel('Posting accounts', { exact: true }).selectOption('Service Revenue');
  await page.getByRole('button', { name: 'Save ledger mapping', exact: true }).click();
  await page.getByText('Open month. Posted actuals appear after close.', { exact: true }).waitFor();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Approve as forecast', exact: true }).click();
  await page.getByText('Approved forecast saved.', { exact: true }).waitFor();
  const fixtureOwner = { id: 'owner', role: 'admin', kind: 'human', companyId: 'taikun' };
  const journal = await engine.call(fixtureOwner, 'document.create', {
    schema: 'JournalEntry', idempotencyKey: 'browser-planning-post',
    data: { entryType: 'Journal Entry', date: '2026-01-20', accounts: [
      { account: 'Test Bank', debit: '10400', credit: '0' },
      { account: 'Service Revenue', debit: '0', credit: '10400' },
    ] },
  });
  await engine.call(fixtureOwner, 'document.submit', {
    schema: 'JournalEntry', name: journal.result.name, expectedVersion: journal.result.version,
    idempotencyKey: 'browser-planning-post-submit',
  });
  const actualsPage = page.url();
  await page.goto(origin + '/#bank');
  await page.getByLabel('Statement bank account').selectOption('Test Bank');
  await page.getByLabel('Statement file (CSV, OFX or QFX)').setInputFiles({
    name: 'january-statement.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('date,amount,fitid,payee\n2026-01-20,10400.00,january-fixture-sale,January fixture\n'),
  });
  await page.getByRole('button', { name: 'Import statement', exact: true }).click();
  await page.getByText('1 imported. 0 already in Books.', { exact: true }).waitFor();
  await page.getByRole('cell', { name: 'January fixture', exact: true }).waitFor();
  const imported = await engine.call(fixtureOwner, 'bank.list', { status: 'review' });
  const importedSale = imported.records.find(({ payee }) => payee === 'January fixture');
  await engine.call(fixtureOwner, 'bank.match', {
    name: importedSale.name, schema: 'JournalEntry', documentName: journal.result.name,
    reason: 'Match the posted fixture sale', idempotencyKey: 'browser-planning-bank-match',
  });
  await page.goto(origin + '/#reconcile');
  await page.locator('#reconcile-date').fill('2026-01-31');
  await page.locator('#reconcile-ending').fill('10400.00');
  await page.getByLabel('Clear all matching lines through this statement date').check();
  await page.getByRole('button', { name: 'Finish reconcile', exact: true }).click();
  await page.getByRole('heading', { name: 'Approved statements' }).waitFor();
  await page.getByRole('cell', { name: '10400.00', exact: true }).waitFor();
  await page.goto(actualsPage);
  await engine.call(fixtureOwner, 'period.close', {
    through: '2026-01-31', reason: 'Browser fixture month close', idempotencyKey: 'browser-planning-close',
  });
  await page.reload();
  await page.getByRole('button', { name: 'Variance for Service revenue $400.00' }).click();
  const detail = page.getByRole('dialog', { name: 'Service revenue · 2026-01' });
  await detail.getByRole('link', { name: journal.result.name, exact: true }).waitFor();
  await page.screenshot({ path: '.evidence/planning-variance-detail.png', animations: 'disabled' });
  await detail.getByRole('button', { name: 'Close transactions' }).click();
  await page.getByText('Add explanation', { exact: true }).click();
  await page.getByLabel('Explanation', { exact: true }).fill('Revenue was $400 above forecast.');
  await page.getByRole('button', { name: 'Save explanation', exact: true }).click();
  await page.getByText('Revenue was $400 above forecast.', { exact: true }).waitFor();
  await page.getByText('Roll forecast forward', { exact: true }).click();
  await page.getByLabel('Closed through', { exact: true }).selectOption('2026-01');
  await page.getByRole('button', { name: 'Create rolled draft', exact: true }).click();
  await page.getByRole('heading', { name: 'Higher targets · after 2026-01', exact: true }).waitFor();
  await page.getByRole('link', { name: 'Statements & board', exact: true }).click();
  await page.getByText('Largest variances · 2026-01', { exact: true }).waitFor();
  await page.screenshot({ path: '.evidence/planning-board.png', animations: 'disabled' });
  const pdfDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export board PDF', exact: true }).click();
  const pdf = await pdfDownload;
  assert.match(pdf.suggestedFilename(), /\.pdf$/);
  await pdf.saveAs('.evidence/planning-board.pdf');
  const xlsxDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export Excel model', exact: true }).click();
  const exported = await xlsxDownload;
  assert.match(exported.suggestedFilename(), /\.xlsx$/);
  await page.getByRole('link', { name: 'Version history', exact: true }).click();
  await page.getByText('Rolled forecast', { exact: true }).waitFor();
  await page.goto(origin + '/#overview');
  await page.reload();
  await page.getByRole('heading', { name: 'Your accounting workspace' }).waitFor();
  await mkdir('.evidence', { recursive: true });
  await page.screenshot({ path: '.evidence/foundation-desktop.png', fullPage: true });
  const customize = page.getByRole('button', { name: 'Customize', exact: true });
  const panel = page.getByRole('dialog', { name: 'Customize' });
  const root = page.locator('html');
  const navbar = page.locator('#books-navbar');
  const sidebar = page.locator('#books-navbar.navbar-vertical');

  assert.equal(await root.getAttribute('data-bs-navbar-position'), 'horizontal');
  await customize.click();
  await panel.getByText('Sidebar', { exact: true }).click();
  await sidebar.waitFor();
  await panel.getByLabel('Color scheme').selectOption('dark');
  await panel.getByLabel('Teal', { exact: true }).locator('..').click();
  await panel.getByLabel('Font family').selectOption('monospace');
  await panel.getByLabel('Base palette').selectOption('slate');
  await page.screenshot({ path: '.evidence/books-customize.png', animations: 'disabled' });
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'hidden' });
  assert.equal(await customize.evaluate((button) => button === document.activeElement), true);

  await page.reload();
  await page.getByRole('heading', { name: 'Your accounting workspace' }).waitFor();
  await sidebar.waitFor();
  for (const [key, value] of Object.entries({
    theme: 'dark',
    'theme-primary': 'teal',
    'theme-font': 'monospace',
    'theme-base': 'slate',
  })) {
    assert.equal(await root.getAttribute('data-bs-' + key), value);
  }
  assert.equal(await navbar.evaluate((element) => getComputedStyle(element).position), 'fixed');
  assert((await page.locator('#content').boundingBox()).x >= (await navbar.boundingBox()).width);
  await page.screenshot({ path: '.evidence/books-sidebar.png', animations: 'disabled' });
  await page.getByRole('link', { name: 'Reports', exact: true }).click();
  await page.getByRole('link', { name: 'Reports', exact: true }).and(page.locator('[aria-current="page"]')).waitFor();

  await page.setViewportSize({ width: 390, height: 844 });
  const menu = page.getByRole('button', { name: 'Toggle navigation', exact: true });
  await menu.click();
  await page.getByRole('button', { name: 'Accounting', exact: true }).click();
  await page.getByRole('link', { name: 'Contacts', exact: true }).click();
  await page.getByRole('heading', { name: 'Contacts', exact: true }).waitFor();
  await page.locator('#books-navigation').waitFor({ state: 'hidden' });
  assert(await customize.isVisible(), 'Customize stays reachable when mobile navigation closes');
  await customize.click();
  await panel.getByLabel('Color scheme').selectOption('dark-nav');
  assert.equal(await root.getAttribute('data-bs-navbar-theme'), 'dark');
  assert.equal(await root.getAttribute('data-bs-theme'), 'light');
  await panel.getByLabel('Color scheme').selectOption('colored');
  assert.equal(await root.getAttribute('data-bs-navbar-theme'), 'primary');
  await panel.getByLabel('Color scheme').selectOption('auto');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForFunction(() => document.documentElement.dataset.bsTheme === 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.bsTheme === 'dark');
  await panel.getByRole('button', { name: 'Reset to defaults' }).click();
  assert.equal(await root.getAttribute('data-bs-navbar-position'), 'horizontal');
  assert.equal(await root.getAttribute('data-bs-theme-primary'), 'books');
  assert.equal(await root.getAttribute('data-bs-theme'), 'light');
  await panel.getByRole('button', { name: 'Done' }).click();
  await panel.waitFor({ state: 'hidden' });
  await menu.click();
  await page.getByRole('link', { name: 'Overview', exact: true }).click();
  await page.getByRole('heading', { name: 'Your accounting workspace' }).waitFor();
  await page.locator('#books-navigation').waitFor({ state: 'hidden' });
  await page.screenshot({ path: '.evidence/foundation-mobile.png', fullPage: true });
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
    true,
    'mobile width',
  );

  const receiptPage = await browser.newPage();
  await receiptPage.goto(origin);
  await receiptPage.locator('#login-email').fill('reset@example.com');
  await receiptPage.locator('#login-password').fill('new-password-1');
  await receiptPage.getByRole('button', { name: 'Sign in', exact: true }).click();
  await receiptPage.getByRole('heading', { name: 'Receipts', exact: true }).waitFor();
  assert.equal(await receiptPage.getByRole('button', { name: 'Accounting', exact: true }).count(), 0);
  assert.equal(await receiptPage.getByRole('button', { name: 'Banking', exact: true }).count(), 0);
  assert.equal(await receiptPage.getByRole('link', { name: 'Planning', exact: true }).count(), 0);
  await receiptPage.getByRole('button', { name: 'Workspace', exact: true }).click();
  assert(await receiptPage.getByRole('link', { name: 'My account', exact: true }).isVisible());
  assert.equal(await receiptPage.getByRole('link', { name: 'Users', exact: true }).count(), 0);
  await receiptPage.close();
  assert.deepEqual(errors, []);
  await page.evaluate(() => document.fonts.ready);
  assert.equal(
    await page.evaluate(() => document.fonts.check('12px tabler-icons')),
    true,
    'icon font',
  );
  console.log(
    'Browser checks passed: password reset, setup, persistent contact edit, report CSV downloads, ten views, operating plans, Excel uploads, live spreadsheet formulas, agent refresh, workbook what-if comparison, ledger mapping and drill-down, forecast roll-forward, board exports, desktop/mobile navigation, appearance, receipt-only corrections, forwarded bill approval and attachment, AP payment and bank match, direct bill matching, routine approval, duplicate bill prevention, no browser exceptions.',
  );
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
  await engine.close();
  await rm(dir, { recursive: true, force: true });
}
