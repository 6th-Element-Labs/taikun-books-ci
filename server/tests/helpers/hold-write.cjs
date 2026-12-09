const { createEngine } = require('../../../dist/engine.cjs');
const file = process.argv[2];
const stale = Number(process.argv[3] || 1000);
const mode = process.argv[4] || 'hold-commit';
const admin = {
  id: 'test:admin',
  role: 'admin',
  kind: 'human',
  companyId: 'taikun',
};
const setup = {
  companyName: 'Test Company',
  fullname: 'Test Admin',
  email: 'test@example.com',
  bankName: 'Test Bank',
  fiscalYearStart: '2026-01-01',
  fiscalYearEnd: '2026-12-31',
  idempotencyKey: 'e2-child-setup',
};
const hang = () => {
  process.send?.(mode);
  return new Promise(() => {});
};
(async () => {
  let holdCommit = false;
  const engine = await createEngine(file, {
    lockStaleMs: stale,
    beforeCommit:
      mode === 'hold-commit' ? () => (holdCommit ? hang() : Promise.resolve()) : undefined,
  });
  await engine.call(admin, 'company.configure', setup);
  holdCommit = true;
  if (mode === 'hold-idle') {
    process.send?.('hold-idle');
    await hang();
  }
  await engine.call(admin, 'document.create', {
    schema: 'JournalEntry',
    data: {
      entryType: 'Journal Entry',
      date: '2026-09-01',
      accounts: [
        { account: 'Test Bank', debit: '100.00', credit: '0' },
        { account: 'Capital Stock', credit: '100.00', debit: '0' },
      ],
    },
    idempotencyKey: 'e2-child-journal',
  });
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
