'use strict';
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = String(text);
  return e;
};
let company,
  schemas = [],
  lastReport,
  routeGeneration = 0,
  csrf = '';
const humanRole = () => company?.actor?.role;
const actorGroups = () =>
  Array.isArray(company?.actor?.groups) && company.actor.groups.length
    ? company.actor.groups
    : humanRole() === 'admin'
      ? ['admin']
      : humanRole() === 'bookkeeper'
        ? ['write', 'receipts']
        : humanRole() === 'reader'
          ? ['read']
          : ['receipts'];
const hasGroup = (name) => {
  const memberOf = actorGroups();
  return memberOf.includes('admin') || memberOf.includes(name);
};
const canSeeBooks = () => hasGroup('write') || hasGroup('read');
const receiptsOnly = () => !canSeeBooks() && hasGroup('receipts');
async function api(action, payload = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (csrf) headers['X-CSRF-Token'] = csrf;
  const response = await fetch('/api/v1/operations/' + action, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401) showLogin();
    throw Object.assign(new Error(data.error?.message || 'The request failed'), {
      code: data.error?.code,
    });
  }
  return data;
}
function notify(message, error = false) {
  const box = $('notice');
  box.className = 'books-notice alert ' + (error ? 'alert-danger' : 'alert-success');
  box.textContent = message;
  box.hidden = false;
  setTimeout(() => (box.hidden = true), 6000);
}
function showAuthError(id, message) {
  const box = $(id);
  if (!box) return;
  box.textContent = message || '';
  box.classList.toggle('d-none', !message);
}
function toggleSecret(id) {
  const input = $(id);
  input.type = input.type === 'password' ? 'text' : 'password';
}
let publicSignup = false;
function showLogin() {
  $('login').hidden = false;
  $('app').hidden = true;
  $('sign-out').hidden = true;
  $('company-label').textContent = '';
  const accept = location.hash.startsWith('#accept/');
  const signup = publicSignup && location.hash === '#signup';
  const forgot = location.hash === '#forgot';
  const reset = location.hash.startsWith('#reset/');
  const alternate = accept || signup || forgot || reset;
  $('login-card').hidden = alternate;
  $('signup-card').hidden = !signup;
  $('accept-form').hidden = !accept;
  $('forgot-card').hidden = !forgot;
  $('reset-card').hidden = !reset;
  $('login-switch').hidden = alternate || !publicSignup;
  $('signup-switch').hidden = !signup;
  $('forgot-switch').hidden = !forgot && !reset;
  if (forgot) {
    $('forgot-form').hidden = false;
    $('forgot-success').hidden = true;
    showAuthError('forgot-error', '');
  }
  if (reset) {
    $('reset-form').hidden = false;
    $('reset-success').hidden = true;
    showAuthError('reset-error', '');
  }
}
function applyNav() {
  const books = canSeeBooks();
  const write = hasGroup('write');
  const admin = hasGroup('admin');
  const receipts = hasGroup('receipts') || write || admin;
  const booksNav = new Set([
    'overview',
    'Party',
    'SalesInvoice',
    'PurchaseInvoice',
    'Payment',
    'JournalEntry',
    'Account',
    'Item',
    'reports',
    'planning',
  ]);
  const writeNav = new Set(['inbox', 'bank', 'reconcile', 'connections', 'activity']);
  document.querySelectorAll('[data-nav]').forEach((a) => {
    const name = a.dataset.nav;
    let show = false;
    if (name === 'account') show = true;
    else if (name === 'receipts') show = receipts;
    else if (['users', 'settings', 'model-usage'].includes(name)) show = admin;
    else if (writeNav.has(name)) show = write || admin;
    else if (booksNav.has(name)) show = books;
    a.hidden = !show;
  });
  document.querySelectorAll('[data-nav-group]').forEach((group) => {
    group.hidden = !group.querySelector('[data-nav]:not([hidden])');
  });
}
function button(text, click, primary = false) {
  const b = el('button', 'btn ' + (primary ? 'btn-primary' : ''), text);
  b.type = 'button';
  b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      await click();
    } catch (e) {
      notify(e.message, true);
    } finally {
      b.disabled = false;
    }
  });
  return b;
}
function heading(title, subtitle) {
  const wrapper = el('div', 'books-heading');
  const copy = el('div');
  copy.append(el('h1', null, title));
  if (subtitle) copy.append(el('p', 'books-intro mt-2 mb-0', subtitle));
  wrapper.append(copy);
  return wrapper;
}
function empty(title, copy) {
  const e = el('div', 'books-empty');
  e.append(el('h2', 'h3', title), el('p', 'text-secondary mb-0', copy));
  return e;
}
function labelOf(schema) {
  return schemas.find((s) => s.name === schema)?.label || schema;
}
function link(text, href, cls = '') {
  const a = el('a', cls, text);
  a.href = href;
  return a;
}
function makeTable(columns) {
  const wrap = el('div', 'books-table table-responsive');
  const table = el('table', 'table table-vcenter');
  const head = el('tr');
  columns.forEach((c) => head.append(el('th', null, c)));
  const thead = el('thead');
  thead.append(head);
  const tbody = el('tbody');
  table.append(thead, tbody);
  wrap.append(table);
  return { wrap, tbody };
}
function fieldInput(field, value, includeDefault = true) {
  let input;
  if (field.type === 'Select') {
    input = el('select', 'form-select');
    input.append(new Option('Choose…', ''));
    for (const option of field.options || [])
      input.append(
        new Option(
          typeof option === 'string' ? option : option.label,
          typeof option === 'string' ? option : option.value,
        ),
      );
  } else if (field.type === 'Text') {
    input = el('textarea', 'form-control');
    input.rows = 3;
  } else {
    input = el('input', 'form-control');
    input.type =
      field.type === 'Date'
        ? 'date'
        : field.type === 'Datetime'
          ? 'datetime-local'
          : field.type === 'Check'
            ? 'checkbox'
            : field.type === 'Password'
              ? 'password'
              : 'text';
    if (field.type === 'Currency') input.inputMode = 'decimal';
  }
  input.name = field.name;
  input.id = 'field-' + field.name + '-' + crypto.randomUUID();
  if (field.type === 'Check') {
    input.className = 'form-check-input';
    input.checked = !!value;
  } else if (value !== undefined && value !== null) {
    input.value = ['Date', 'Datetime'].includes(field.type)
      ? String(value).slice(0, field.type === 'Date' ? 10 : 16)
      : String(value);
  }
  if (field.required) input.required = true;
  const wrap = el('div', field.type === 'Text' ? 'col-12 mb-3' : 'col-md-6 mb-3');
  const label = el('label', 'form-label', field.label);
  label.htmlFor = input.id;
  wrap.append(label, input);
  if (field.type === 'Link' && schemas.some((s) => s.name === field.target)) {
    const choices = el('datalist');
    choices.id = input.id + '-choices';
    input.setAttribute('list', choices.id);
    input.addEventListener(
      'focus',
      async () => {
        try {
          const response = await api('document.list', {
            schema: field.target,
            limit: 200,
          });
          choices.replaceChildren(
            ...response.records.map((record) => {
              const option = el('option');
              option.value = record.name;
              return option;
            }),
          );
        } catch (error) {
          notify(error.message, true);
        }
      },
      { once: true },
    );
    wrap.append(choices);
  }

  return {
    wrap,
    input,
    read: () =>
      field.type === 'Check'
        ? input.checked
        : ['Int', 'Float', 'Percent'].includes(field.type) && input.value !== ''
          ? Number(input.value)
          : input.value,
  };
}
function recordForm(fields, data = {}, isNew = false) {
  const root = el('div', 'row');
  const readers = [];
  for (const field of fields.filter(
    (f) =>
      !f.hidden &&
      !f.readOnly &&
      !['Attachment', 'AttachImage', 'Secret', 'Password'].includes(f.type),
  )) {
    if (field.type === 'Table') {
      const section = el('section', 'col-12 books-line-items');
      section.append(el('h2', 'h3', field.label));
      const rows = el('div');
      const rowReaders = [];
      const addRow = (values = {}) => {
        const row = el('div', 'row');
        const children = recordForm(field.fields, values, true);
        const item = { read: children.read, active: true };
        rowReaders.push(item);
        row.append(
          children.root,
          button('Remove row', () => {
            item.active = false;
            row.remove();
          }),
        );
        rows.append(row);
      };
      (Array.isArray(data[field.name]) ? data[field.name] : []).forEach(addRow);
      section.append(
        rows,
        button('Add row', () => addRow()),
      );
      root.append(section);
      readers.push(() => [
        field.name,
        rowReaders.filter((r) => r.active).map((r) => r.read()),
      ]);
    } else {
      const value = field.name === 'name' && isNew ? '' : data[field.name];
      const control = fieldInput(field, value);
      root.append(control.wrap);
      readers.push(() => [field.name, control.read()]);
    }
  }
  return {
    root,
    read: () =>
      Object.fromEntries(
        readers.map((read) => read()).filter(([, value]) => !isNew || value !== ''),
      ),
  };
}
async function setupView() {
  const content = $('content');
  content.replaceChildren(
    heading(
      'Set up your company books',
      'United States · USD. Confirm your company details and accounting year.',
    ),
  );
  if (!hasGroup('admin')) {
    content.append(
      empty('Setup is required', 'An administrator must configure the company.'),
    );
    return;
  }
  const fields = [
    ['companyName', 'Company name', 'Data'],
    ['fullname', 'Account owner', 'Data'],
    ['email', 'Email', 'Data'],
    ['bankName', 'Primary bank account name', 'Data'],
    ['fiscalYearStart', 'Fiscal year starts', 'Date'],
    ['fiscalYearEnd', 'Fiscal year ends', 'Date'],
  ].map(([name, label, type]) => ({ name, label, type, required: true }));
  const form = el('form', 'books-record-form');
  const controls = recordForm(fields, {}, true);
  const submit = el('button', 'btn btn-primary', 'Create company books');
  submit.type = 'submit';
  form.append(controls.root, submit);
  content.append(form);
  let requestKey = crypto.randomUUID();
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    try {
      await api('company.configure', {
        ...controls.read(),
        idempotencyKey: requestKey,
      });
      await boot();
      notify('Company books created.');
    } catch (e) {
      notify(e.message, true);
    } finally {
      submit.disabled = false;
    }
  });
}
async function overview() {
  company = await api('company.status');
  const content = $('content');
  content.replaceChildren(
    heading(
      'Your accounting workspace',
      'A clear view of your books and the work that needs attention.',
    ),
  );
  const metrics = el('div', 'row mb-4');
  for (const metric of company.metrics) {
    const card = el('div', 'col-6 col-lg-3 books-metric');
    card.append(
      link(metric.label, '#records/' + metric.schema, 'text-secondary d-block mb-2'),
      el('strong', null, metric.count),
    );
    metrics.append(card);
  }
  content.append(metrics);
  const block = el('section', 'mb-4');
  block.append(
    el('h2', 'h3', 'Bring your financial activity together'),
    el(
      'p',
      'text-secondary',
      'Financial connections and email intake have not been configured. You can maintain accounting records and run reports now.',
    ),
    link('View connections', '#connections', 'btn'),
  );
  content.append(block);
  const shortcuts = el('section');
  shortcuts.append(el('h2', 'h3', 'Work with your books'));
  const links = el('div', 'd-flex flex-wrap gap-2');
  for (const [text, href] of [
    ['View accounts', '#records/Account'],
    ['Run a report', '#reports'],
    ['Review activity', '#activity'],
    ['Quotes', '#records/SalesQuote'],
    ['Taxes', '#records/Tax'],
  ])
    links.append(link(text, href, 'btn'));
  shortcuts.append(links);
  content.append(shortcuts);
}
async function records(schema, offset = 0) {
  const meta = schemas.find((s) => s.name === schema);
  if (!meta) throw new Error('This record type is not available');
  const result = await api('document.list', { schema, offset });
  const content = $('content');
  const head = heading(meta.label, `${result.total} records`);
  if (meta.writable && humanRole() !== 'reader')
    head.append(link('New record', '#new/' + schema, 'btn btn-primary'));
  content.replaceChildren(head);
  if (!result.records.length) {
    content.append(empty('No records yet', 'Create your first record to get started.'));
    return;
  }
  const { wrap, tbody } = makeTable([
    'Record',
    'Status',
    'Party / account',
    'Amount',
    'Updated',
  ]);
  for (const record of result.records) {
    const tr = el('tr');
    const title = el('td');
    title.append(
      link(record.name, `#record/${schema}/${encodeURIComponent(record.name)}`),
    );
    tr.append(
      title,
      el('td', null, record.status),
      el('td', null, record.data.party || record.data.parentAccount || '—'),
      el('td', null, record.data.grandTotal ?? record.data.amount ?? '—'),
      el(
        'td',
        'text-secondary',
        record.data.modified ? String(record.data.modified).slice(0, 10) : '—',
      ),
    );
    tbody.append(tr);
  }
  content.append(wrap);
  const pager = el('div', 'd-flex gap-2 mt-3');
  if (offset)
    pager.append(
      button('Previous', () => records(schema, Math.max(0, offset - result.limit))),
    );
  if (offset + result.limit < result.total)
    pager.append(button('Next', () => records(schema, offset + result.limit)));
  content.append(pager);
}
async function recordView(schema, name) {
  const isNew = !name;
  const record = isNew
    ? await api('schema.get', { schema })
    : await api('document.get', { schema, name });
  const content = $('content');
  const head = heading(
    isNew ? 'New ' + labelOf(schema).toLowerCase() : name,
    isNew ? 'Save a draft. Accounting rules are checked by the server.' : record.status,
  );
  head.append(
    link('Back to ' + labelOf(schema).toLowerCase(), '#records/' + schema, 'btn'),
  );
  content.replaceChildren(head);
  const data = isNew ? record.defaults : record.data;
  const editable =
    humanRole() !== 'reader' && (isNew ? record.writable : record.actions.update);
  if (editable) {
    const form = el('form', 'books-record-form');
    const controls = recordForm(record.fields, data, isNew);
    const submit = el(
      'button',
      'btn btn-primary',
      isNew ? 'Save draft' : 'Save changes',
    );
    submit.type = 'submit';
    form.append(controls.root, submit);
    content.append(form);
    let pending;
    form.addEventListener('input', () => (pending = undefined));
    form.addEventListener('change', () => (pending = undefined));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      submit.disabled = true;
      try {
        pending ??= {
          schema,
          data: controls.read(),
          idempotencyKey: crypto.randomUUID(),
          ...(isNew ? {} : { name, expectedVersion: record.version }),
        };
        const response = await api(
          isNew ? 'document.create' : 'document.update',
          pending,
        );
        notify('Record saved.');
        if (isNew)
          location.hash = `record/${schema}/${encodeURIComponent(response.result.name)}`;
        else await route();
      } catch (e) {
        notify(e.message, true);
      } finally {
        submit.disabled = false;
      }
    });
  }
  const details = el('details', 'books-readonly');
  const summary = el('summary', 'fw-semibold', 'Record details');
  details.append(summary);
  if (!editable) details.open = true;
  const dl = el('dl', 'mt-3');
  for (const field of record.fields.filter((f) => !f.hidden && f.type !== 'Table')) {
    const value = data?.[field.name];
    if (value === undefined || value === null || value === '') continue;
    dl.append(el('dt', 'text-secondary', field.label), el('dd', null, value));
  }
  details.append(dl);
  for (const field of record.fields.filter((f) => f.type === 'Table')) {
    const rows = data?.[field.name];
    if (!Array.isArray(rows) || !rows.length) continue;
    const columns = field.fields.filter((f) => !f.hidden);
    const table = makeTable(columns.map((f) => f.label));
    for (const row of rows) {
      const tr = el('tr');
      columns.forEach((f) => tr.append(el('td', null, row[f.name] ?? '')));
      table.tbody.append(tr);
    }
    details.append(el('h3', 'h4 mt-3', field.label), table.wrap);
  }
  content.append(details);
  if (!isNew) {
    const actions = el('div', 'd-flex gap-2 mt-3');
    if (schema === 'PurchaseInvoice' && record.status === 'Posted' && humanRole() !== 'reader' &&
        Number(data.outstandingAmount) > 0 && !data.returnAgainst)
      actions.append(link('Record payment', '#new/Payment/' + encodeURIComponent(name), 'btn btn-primary'));
    if (record.actions.submit && humanRole() !== 'reader')
      actions.append(
        button(
          'Post to ledger',
          async () => {
            await api('document.submit', {
              schema,
              name,
              expectedVersion: record.version,
              idempotencyKey: crypto.randomUUID(),
            });
            notify('Record posted.');
            await route();
          },
          true,
        ),
      );
    if (record.actions.cancel && humanRole() === 'admin')
      actions.append(
        button('Cancel posted record', async () => {
          const reason = window.prompt(
            'Enter a cancellation reason (3 to 500 characters).',
          );
          if (reason == null) return;
          const text = reason.trim();
          if (text.length < 3 || text.length > 500) {
            notify('Cancellation reason must be 3 to 500 characters.', true);
            return;
          }
          await api('document.cancel', {
            schema,
            name,
            expectedVersion: record.version,
            reason: text,
            idempotencyKey: crypto.randomUUID(),
          });
          notify('Record cancelled.');
          await route();
        }),
      );
    content.append(actions);
    await evidencePanel(content, schema, name);
  }
}
async function billPaymentView(name) {
  const [bill, funding, methods] = await Promise.all([
    api('document.get', { schema: 'PurchaseInvoice', name }),
    api('expense.funding.get'),
    api('document.list', { schema: 'PaymentMethod', limit: 200 }),
  ]);
  if (bill.status !== 'Posted' || bill.data.returnAgainst || !(Number(bill.data.outstandingAmount) > 0))
    throw new Error('Select a posted bill with a balance due.');
  const head = heading('Record bill payment', bill.name + ' · ' + bill.data.party);
  head.append(link('Back to bill', '#record/PurchaseInvoice/' + encodeURIComponent(bill.name), 'btn'));
  const form = el('form', 'books-record-form');
  const controls = recordForm([
    { name: 'date', label: 'Payment date', type: 'Date', required: true },
    { name: 'account', label: 'Paid from', type: 'Select', required: true,
      options: funding.eligible.cash.map((value) => ({ value, label: value })) },
    { name: 'amount', label: 'Payment amount (USD)', type: 'Currency', required: true },
    { name: 'paymentMethod', label: 'Payment method', type: 'Select', required: true,
      options: methods.records.map(({ name: value }) => ({ value, label: value })) },
    { name: 'referenceId', label: 'Payment reference', type: 'Data' },
  ], { amount: bill.data.outstandingAmount }, true);
  const save = el('button', 'btn btn-primary', 'Save payment draft');
  save.type = 'submit';
  form.append(controls.root, save);
  let key = crypto.randomUUID();
  form.addEventListener('input', () => (key = crypto.randomUUID()));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    save.disabled = true;
    try {
      const values = controls.read();
      const amount = intakeUSD(values.amount);
      const created = await api('document.create', {
        schema: 'Payment', idempotencyKey: key,
        data: { ...values, amount, party: bill.data.party, paymentType: 'Pay', paymentAccount: bill.data.account,
          for: [{ referenceType: 'PurchaseInvoice', referenceName: bill.name, amount }] },
      });
      location.hash = '#record/Payment/' + encodeURIComponent(created.result.name);
    } catch (error) {
      notify(error.message, true);
    } finally {
      save.disabled = false;
    }
  });
  $('content').replaceChildren(head, form);
}

const evidenceSchemas = [
  'SalesInvoice',
  'PurchaseInvoice',
  'Payment',
  'JournalEntry',
  'BankLine',
];
async function evidencePanel(parent, schema, recordName) {
  if (!evidenceSchemas.includes(schema) || !recordName) return;
  const listed = await api('evidence.list', { schema, recordName, limit: 50 });
  const box = el('div', 'mt-4');
  box.append(el('h2', 'h3', 'Evidence'));
  if (!listed.records.length)
    box.append(el('p', 'text-secondary', 'No files are linked to this record.'));
  else {
    const { wrap, tbody } = makeTable(['File', '']);
    for (const row of listed.records) {
      const tr = el('tr');
      tr.append(el('td', null, row.filename));
      const cell = el('td', 'text-end');
      if (humanRole() !== 'reader')
        cell.append(
          button('Detach', async () => {
            await api('evidence.detach', {
              evidenceId: row.id,
              schema,
              recordName,
              idempotencyKey: crypto.randomUUID(),
            });
            notify('Evidence detached.');
            await route();
          }),
        );
      tr.append(cell);
      tbody.append(tr);
    }
    box.append(wrap);
  }
  if (humanRole() !== 'reader') {
    const input = el('input', 'form-control mb-2');
    input.type = 'file';
    box.append(
      el('p', 'text-secondary', 'Attach a file. This does not post the ledger.'),
      input,
      button(
        'Upload and attach',
        async () => {
          const file = input.files?.[0];
          if (!file) throw new Error('Choose a file first.');
          const contentBase64 = await fileToBase64(file);
          const ingested = await api('evidence.ingest', {
            filename: file.name,
            mimeType: file.type || 'application/octet-stream',
            contentBase64,
            idempotencyKey: crypto.randomUUID(),
          });
          await api('evidence.attach', {
            evidenceId: ingested.result.id,
            schema,
            recordName,
            idempotencyKey: crypto.randomUUID(),
          });
          notify('Evidence attached.');
          await route();
        },
        true,
      ),
    );
  }
  parent.append(box);
}
function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result || '');
      const cut = text.indexOf(',');
      resolve(cut >= 0 ? text.slice(cut + 1) : text);
    };
    reader.onerror = () => reject(new Error('The file could not be read.'));
    reader.readAsDataURL(file);
  });
}
async function inboxView() {
  const mail = await api('mail.list', { limit: 50 });
  const files = await api('evidence.list', { limit: 50 });
  const content = $('content');
  content.replaceChildren(
    heading('Inbox', 'Stored mail and files. Attach them to a record. This does not post the ledger.'),
  );
  if (!mail.records.length && !files.records.length) {
    content.append(
      empty('No stored mail or files.', company.forwardingAddress
        ? 'Send a message to ' + company.forwardingAddress + ' or upload a file.'
        : 'Upload a file or ask your administrator to configure email intake.'),
    );
  } else {
    if (mail.records.length) {
      content.append(el('h2', 'h3', 'Messages'));
      const { wrap, tbody } = makeTable(['Subject', 'From', 'Received']);
      for (const row of mail.records) {
        const tr = el('tr');
        tr.append(
          el('td', null, row.subject || '—'),
          el('td', null, row.fromAddr || '—'),
          el('td', 'text-secondary', String(row.received || '').slice(0, 16)),
        );
        tbody.append(tr);
      }
      content.append(wrap);
    }
    if (files.records.length) {
      content.append(el('h2', 'h3 mt-4', 'Files'));
      const { wrap, tbody } = makeTable(['File', 'Linked message']);
      for (const row of files.records) {
        const tr = el('tr');
        tr.append(el('td', null, row.filename), el('td', null, row.messageId || '—'));
        tbody.append(tr);
      }
      content.append(wrap);
    }
  }
  if (humanRole() !== 'reader') {
    const evidenceId = el('input', 'form-control mb-2');
    evidenceId.placeholder = 'Evidence id';
    const schema = el('input', 'form-control mb-2');
    schema.placeholder = 'SalesInvoice, PurchaseInvoice, Payment, JournalEntry, or BankLine';
    const recordName = el('input', 'form-control mb-2');
    recordName.placeholder = 'Record name';
    const upload = el('input', 'form-control mb-2');
    upload.type = 'file';
    content.append(
      el('h2', 'h3 mt-4', 'Attach or upload'),
      upload,
      button(
        'Upload file',
        async () => {
          const file = upload.files?.[0];
          if (!file) throw new Error('Choose a file first.');
          await api('evidence.ingest', {
            filename: file.name,
            mimeType: file.type || 'application/octet-stream',
            contentBase64: await fileToBase64(file),
            idempotencyKey: crypto.randomUUID(),
          });
          notify('File stored.');
          await inboxView();
        },
        true,
      ),
      el('label', 'form-label mt-3', 'Evidence id'),
      evidenceId,
      el('label', 'form-label', 'Record type'),
      schema,
      el('label', 'form-label', 'Record name'),
      recordName,
      button('Attach to record', async () => {
        await api('evidence.attach', {
          evidenceId: evidenceId.value.trim(),
          schema: schema.value.trim(),
          recordName: recordName.value.trim(),
          idempotencyKey: crypto.randomUUID(),
        });
        notify('Evidence attached.');
        await inboxView();
      }),
    );
  }
}
async function reportsView(selected) {
  const reports = await api('report.list');
  const content = $('content');
  content.replaceChildren(
    heading('Financial reports', 'Run reports directly from the accounting ledger.'),
  );
  if (!selected) {
    const { wrap, tbody } = makeTable(['Report', '']);
    reports.forEach((report) => {
      const tr = el('tr');
      tr.append(el('td', null, report.title));
      const cell = el('td', 'text-end');
      cell.append(link('Open report', '#reports/' + report.name, 'btn btn-sm'));
      tr.append(cell);
      tbody.append(tr);
    });
    content.append(wrap);
    return;
  }
  const result = await api('report.run', { report: selected });
  lastReport = result;
  const head = heading(result.title);
  head.append(
    link('All reports', '#reports', 'btn'),
    button('Download CSV', async () => {
      const exported = await api('report.export', {
        report: selected,
        filters: lastReport.filterValues,
      });
      const url = URL.createObjectURL(
        new Blob([exported.content], { type: exported.mimeType }),
      );
      const download = link('', url);
      download.download = exported.filename;
      document.body.append(download);
      download.click();
      download.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }),
  );
  content.replaceChildren(head);
  const form = el('form', 'books-filters');
  const inputs = [];
  for (const field of result.filters) {
    const control = fieldInput(
      {
        name: field.fieldname,
        label: field.label || field.fieldname,
        type: field.fieldtype,
        required: field.required,
        options: field.options,
      },
      result.filterValues[field.fieldname],
    );
    control.wrap.className = '';
    form.append(control.wrap);
    inputs.push([field.fieldname, control]);
  }
  const submit = el('button', 'btn btn-primary', 'Run report');
  submit.type = 'submit';
  form.append(submit);
  content.append(form);
  const output = el('div');
  content.append(output);
  drawReport(result, output);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    try {
      const filters = Object.fromEntries(
        inputs.map(([name, c]) => [name, c.read()]).filter(([, v]) => v !== ''),
      );
      const updated = await api('report.run', { report: selected, filters });
      lastReport = updated;
      drawReport(updated, output);
    } catch (e) {
      notify(e.message, true);
    } finally {
      submit.disabled = false;
    }
  });
}
function drawReport(result, output) {
  const table = makeTable(result.columns.map((c) => c.label || c.fieldname));
  table.wrap.classList.add('books-report');
  for (const row of result.rows) {
    const tr = el('tr', row.isGroup ? 'group' : '');
    for (const cell of row.cells) {
      const td = el('td', cell.align === 'right' ? 'text-end' : null);
      if (cell.record)
        td.append(link(cell.value, '#record/' + cell.record.schema + '/' + encodeURIComponent(cell.record.name)));
      else td.textContent = cell.value ?? '';
      if (cell.bold) td.classList.add('fw-bold');
      if (cell.indent)
        td.style.paddingLeft = Math.min(8, Number(cell.indent)) * 12 + 12 + 'px';
      tr.append(td);
    }
    table.tbody.append(tr);
  }
  output.replaceChildren(
    table.wrap,
    ...(result.notes || []).map((note) => el('p', 'text-secondary small mt-2', note)),
    el('p', 'text-secondary small mt-3', 'Generated ' + result.generatedAt),
  );
}
async function aiSettingsCard() {
  const response = await fetch('/api/settings/ai');
  if (!response.ok) throw new Error('Books could not load AI settings.');
  let state = await response.json();
  const body = el('div', 'card-body');
  const card = el('section', 'card mt-4');
  card.append(body);
  body.append(el('h2', 'card-title', 'AI extraction'));
  if (state.mode !== 'managed') {
    body.append(el('p', 'text-secondary mb-0', state.mode === 'external'
      ? 'This instance uses an AI connection managed by your administrator.'
      : 'Your administrator can enable the LiteLLM gateway for this instance.'));
    return card;
  }
  const status = el('p', 'mb-2');
  const message = el('p', 'small mb-0');
  message.setAttribute('role', 'status');
  const form = el('form', 'd-grid gap-2');
  const label = el('label', 'form-label mb-0', 'OpenAI project API key');
  label.htmlFor = 'books-provider-key';
  const input = el('input', 'form-control');
  input.id = label.htmlFor;
  input.type = 'password';
  input.autocomplete = 'off';
  input.required = true;
  input.maxLength = 515;
  const actions = el('div', 'd-flex flex-wrap gap-2');
  const save = el('button', 'btn btn-primary', 'Test and save key');
  save.type = 'submit';
  const test = button('Test connection', () => void run('test', 'Connection test passed.'));
  const disconnect = button('Disconnect AI', () => void run('disconnect', 'AI extraction disconnected.'));
  actions.append(save, test, disconnect);
  form.append(label, input, actions, message);
  body.append(status, el('p', 'text-secondary small', 'LiteLLM uses your project key for receipt and bill extraction.'), form);
  function render() {
    status.textContent = state.configured ? 'OpenAI connected through LiteLLM' : 'OpenAI is disconnected';
    input.placeholder = state.configured ? 'Enter a replacement key' : 'Enter an OpenAI project API key';
    test.hidden = disconnect.hidden = !state.configured;
  }
  async function run(operation, success, key) {
    for (const control of [input, save, test, disconnect]) control.disabled = true;
    message.className = 'text-secondary small mb-0';
    message.textContent = operation === 'disconnect' ? 'Disconnecting…' : 'Testing through LiteLLM…';
    try {
      const result = await fetch('/api/settings/ai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ operation, version: state.version, key }),
      });
      const data = await result.json();
      if (!result.ok) throw new Error(data.error?.message || 'The AI settings could not be updated.');
      state = data;
      message.textContent = success;
      message.className = 'text-success small mb-0';
      const connection = $('books-ai-connection-status');
      if (connection) connection.textContent = state.configured ? 'configured' : 'not configured';
      render();
    } catch (error) {
      message.textContent = error.message;
      message.className = 'text-danger small mb-0';
    } finally {
      input.value = '';
      for (const control of [input, save, test, disconnect]) control.disabled = false;
    }
  }
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const key = input.value.trim();
    input.value = '';
    void run('save', 'Key tested and saved.', key);
  });
  render();
  return card;
}
async function connections() {
  const generation = routeGeneration;
  const state = await api('connections.status');
  if (generation !== routeGeneration) return;
  const content = $('content');
  content.replaceChildren(heading('Connections', state.message));
  if (hasGroup('admin')) content.append(link('Model Usage', '#model-usage', 'btn mb-3'));
  const { wrap, tbody } = makeTable(['Source', 'Status']);
  state.paths.forEach((source) => {
    const tr = el('tr');
    const status = el('td', 'text-secondary', source.status.replaceAll('_', ' '));
    if (source.id === 'ai-extraction') status.id = 'books-ai-connection-status';
    tr.append(el('td', null, source.label), status);
    tbody.append(tr);
  });
  content.append(wrap);
  if (hasGroup('admin')) {
    const settings = await aiSettingsCard();
    if (generation === routeGeneration) content.append(settings);
  }
}
const usageWorkflowLabel = {
  'receipt-extraction': 'Receipt extraction',
  'bill-extraction': 'Bill extraction',
  'document-extraction': 'Document extraction',
};

async function modelUsageView(range, page, generation) {
  const days = ['7', '30', '90', 'all'].includes(range) ? range : '30';
  const offset = Math.max(0, Number.parseInt(page, 10) || 0);
  const { totals, workflows, recent, limit } = await api('model.usage', { days, offset });
  if (generation !== routeGeneration) return;
  const number = new Intl.NumberFormat();
  const dollars = new Intl.NumberFormat('en-US', {
    style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 6,
  });
  const cost = (amount) => amount === null ? '—' : dollars.format(amount);
  const title = heading('Model Usage', 'AI calls, tokens and estimated cost by workflow');
  const toolbar = el('div', 'd-flex flex-wrap align-items-center gap-2 mb-3');
  const label = el('label', 'form-label mb-0', 'Date range');
  label.htmlFor = 'books-usage-range';
  const rangeSelect = el('select', 'form-select w-auto');
  rangeSelect.id = label.htmlFor;
  for (const [value, name] of [['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days'], ['all', 'All time']])
    rangeSelect.append(new Option(name, value));
  rangeSelect.value = days;
  rangeSelect.onchange = () => { location.hash = '#model-usage/' + rangeSelect.value; };
  toolbar.append(label, rangeSelect, button('Refresh', route));

  const cards = el('div', 'row row-deck row-cards mb-3');
  const unpriced = totals.calls - totals.pricedCalls;
  for (const [name, value, detail] of [
    ['Model calls', number.format(totals.calls), number.format(totals.failedCalls) + ' failed'],
    ['Reported tokens', number.format(totals.tokens), number.format(totals.callsWithTokens) + ' calls reported tokens'],
    ['Estimated cost (USD)', cost(totals.costUsd), unpriced ? number.format(unpriced) + ' calls without a LiteLLM price' : 'LiteLLM estimates'],
  ]) {
    const col = el('div', 'col-sm-4');
    const card = el('div', 'card');
    const body = el('div', 'card-body');
    body.append(el('div', 'subheader', name), el('div', 'h2 my-2', value), el('div', 'text-secondary small', detail));
    card.append(body);
    col.append(card);
    cards.append(col);
  }
  const content = $('content');
  content.replaceChildren(title, toolbar, cards);
  if (!totals.calls) {
    content.append(
      empty('No model calls in this period', 'Calls appear here after Books runs AI extraction on a receipt or bill.'),
      company.configured
        ? link('Open AI connection settings', '#connections', 'btn mt-3')
        : link('Finish company setup', '#overview', 'btn mt-3'),
    );
    return;
  }
  const byWorkflow = makeTable(['Workflow', 'Calls', 'Tokens', 'Estimated cost', 'Priced calls', 'Failures', 'Avg. latency']);
  for (const row of workflows) {
    const tr = el('tr');
    for (const value of [
      usageWorkflowLabel[row.workflow] || row.workflow, number.format(row.calls), number.format(row.tokens),
      cost(row.costUsd), number.format(row.pricedCalls), number.format(row.failedCalls),
      row.averageLatencyMs === null ? '—' : number.format(row.averageLatencyMs) + ' ms',
    ]) tr.append(el('td', null, value));
    byWorkflow.tbody.append(tr);
  }
  content.append(el('h2', 'h3 mt-4', 'By workflow'), byWorkflow.wrap);
  const calls = makeTable(['Time', 'Workflow', 'Model', 'Tokens', 'Estimated cost', 'Outcome', 'Latency', 'Run ID']);
  for (const row of recent) {
    const tr = el('tr');
    const run = el('td', 'font-monospace', row.runId ? row.runId.slice(0, 8) : '—');
    if (row.runId) run.title = row.runId;
    for (const value of [
      new Date(row.created).toLocaleString(), usageWorkflowLabel[row.workflow] || row.workflow, row.model ?? '—',
      row.tokens === null ? '—' : number.format(row.tokens), cost(row.costUsd),
      row.outcome?.replaceAll('_', ' ') ?? '—', row.latencyMs === null ? '—' : number.format(row.latencyMs) + ' ms',
    ]) tr.append(el('td', null, value));
    tr.append(run);
    calls.tbody.append(tr);
  }
  content.append(el('h2', 'h3 mt-4', 'Recent model calls'), calls.wrap);
  const pages = el('div', 'd-flex gap-2 mt-3');
  if (offset > 0) pages.append(link('Previous calls', '#model-usage/' + days + '/' + Math.max(0, offset - limit), 'btn'));
  if (offset + limit < totals.calls) pages.append(link('Next calls', '#model-usage/' + days + '/' + (offset + limit), 'btn'));
  if (pages.childElementCount) content.append(pages);
}

function ownerPaidForm() {
  const box = el('div', 'mt-4');
  box.append(
    el('h2', 'h3', 'Owner-paid company cost'),
    el(
      'p',
      'text-secondary',
      'Use this when the owner paid a company cost from a personal account. This posts equity. It does not use a bank line. Exclude a statement line that is not a company event.',
    ),
  );
  const date = el('input', 'form-control mb-2');
  date.type = 'date';
  date.id = 'owner-paid-date';
  const amount = el('input', 'form-control mb-2');
  amount.placeholder = 'Amount';
  amount.id = 'owner-paid-amount';
  const category = el('input', 'form-control mb-2');
  category.placeholder = 'Category account';
  category.id = 'owner-paid-category';
  const payee = el('input', 'form-control mb-2');
  payee.placeholder = 'Payee';
  payee.id = 'owner-paid-payee';
  box.append(
    el('label', null, 'Date'),
    date,
    el('label', null, 'Amount'),
    amount,
    el('label', null, 'Category account'),
    category,
    el('label', null, 'Payee'),
    payee,
    button(
      'Record owner-paid company cost',
      async () => {
        await api('bank.add', {
          kind: 'journal',
          funding: 'owner',
          categoryAccount: category.value,
          amount: amount.value,
          date: date.value,
          payee: payee.value,
          idempotencyKey: 'ui-owner-' + Date.now(),
        });
        notify('Owner-paid company cost recorded.');
        await bankView();
      },
      true,
    ),
  );
  return box;
}
function bankBillPicker(row, offset) {
  const details = el('details', 'mt-2 text-start');
  const summary = el('summary', 'btn btn-sm', 'Match to bill');
  const search = el('input', 'form-control form-control-sm my-2');
  search.placeholder = 'Supplier or invoice number';
  search.setAttribute('aria-label', search.placeholder);
  const results = el('div', 'mt-2');
  async function loadBills() {
    const { candidates } = await api('bank.bill.list', { name: row.name, search: search.value });
    results.replaceChildren();
    if (!candidates.length) {
      results.append(el('p', 'text-secondary', 'No eligible open bills.'));
      return;
    }
    const selection = el('select', 'form-select form-select-sm');
    selection.setAttribute('aria-label', 'Bill to match');
    selection.append(new Option('Choose a bill', ''));
    for (const bill of candidates) {
      const invoice = bill.supplierInvoiceNumber || bill.name;
      selection.append(new Option(`${bill.party} · ${invoice} · USD ${bill.outstandingAmount} due`, bill.name));
    }
    results.append(selection, button('Record and match payment', async () => {
      const bill = candidates.find(({ name }) => name === selection.value);
      if (!bill) throw new Error('Choose the bill paid by this withdrawal.');
      await api('bank.bill.apply', {
        name: row.name, billName: bill.name, expectedVersion: bill.expectedVersion,
        idempotencyKey: crypto.randomUUID(),
      });
      notify('Bill payment recorded and matched.');
      await bankView(offset);
    }, true));
  }
  details.append(summary, el('p', 'mb-1', 'Payment amount: USD ' + row.amount.slice(1)),
    search, button('Find bills', loadBills), results);
  details.addEventListener('toggle', () => {
    if (details.open) loadBills().catch((error) => notify(error.message, true));
  }, { once: true });
  return details;
}

async function bankView(offset = 0) {
  const limit = 50;
  const generation = routeGeneration;
  const [listed, accounts, connections] = await Promise.all([
    api('bank.list', { status: 'review', limit, offset }),
    hasGroup('admin') || hasGroup('write')
      ? api('document.list', { schema: 'Account', limit: 200 })
      : null,
    api('connections.status'),
  ]);
  if (generation !== routeGeneration) return;
  const content = $('content');
  content.replaceChildren(
    heading('For Review', 'Match, add, or exclude downloaded transactions and imported statement lines.'),
  );
  const feed = connections.providers.find(({ id }) => id === 'plaid');
  if (feed) {
    const status = el('section', 'my-3');
    status.append(el('h2', 'h3', feed.label));
    const notes = [
      feed.automatic ? 'Automatic sync every four hours' : 'Manual sync',
      feed.lastSyncAt ? 'Last sync ' + new Date(feed.lastSyncAt).toLocaleString() : 'Waiting for first sync',
    ];
    if (feed.status === 'reconnect_required') notes.push('Bank sign-in needs renewal in Plaid');
    if (feed.status === 'sync_failed') notes.push('Last sync failed');
    if (feed.status === 'syncing') notes.push('Sync in progress');
    status.append(el('p', 'text-secondary', notes.join(' · ')));
    if (accounts) status.append(button('Sync now', async () => {
      const { result } = await api('bank.sync', { idempotencyKey: crypto.randomUUID() });
      notify(`${result.added} new · ${result.updated} updated · ${result.removed} removed · ${result.held} held for review`);
      if (generation === routeGeneration) await bankView();
    }, true));
    const issues = await api('bank.list', { bankAccount: feed.bankAccount, feedIssues: true, limit: 50 });
    if (generation !== routeGeneration) return;
    if (issues.total) {
      const details = el('details', 'mt-2');
      details.append(el('summary', null, `Bank feed exceptions (${issues.total})`));
      for (const row of issues.records) {
        const reason = {
          overlap: 'Possible overlap with the other bank source',
          changed_after_posting: 'The bank changed a transaction already linked to the books',
          removed_after_posting: 'The bank removed a transaction already linked to the books',
        }[row.feedIssue];
        const issue = el('p', 'my-1', `${row.date} · USD ${row.amount} · ${row.payee} · ${reason}`);
        if (row.status === 'excluded' && row.feedIssue === 'overlap' && hasGroup('admin')) {
          issue.append(' ', button('Return to For Review', async () => {
            await api('bank.include', {
              name: row.name, reason: 'Confirmed separate bank transaction', idempotencyKey: crypto.randomUUID(),
            });
            if (generation === routeGeneration) await bankView();
          }));
        }
        details.append(issue);
      }
      status.append(details);
    }
    content.append(status);
  }
  if (accounts) {
    const banks = accounts.records.filter(({ data }) => data?.accountType === 'Bank' && !data.isGroup);
    const upload = el('section', 'my-3');
    upload.append(el('h2', 'h3', 'Import bank statement'));
    const account = el('select', 'form-select mb-2');
    account.id = 'bank-import-account';
    account.append(new Option('Choose a bank account', ''));
    for (const bank of banks) account.append(new Option(bank.name, bank.name));
    if (banks.length === 1) account.value = banks[0].name;
    const file = el('input', 'form-control mb-2');
    file.type = 'file';
    file.id = 'bank-import-file';
    file.accept = '.csv,.ofx,.qfx';
    const accountLabel = el('label', 'form-label', 'Statement bank account');
    accountLabel.htmlFor = account.id;
    const fileLabel = el('label', 'form-label', 'Statement file (CSV, OFX or QFX)');
    fileLabel.htmlFor = file.id;
    upload.append(accountLabel, account, fileLabel, file, button('Import statement', async () => {
      const picked = file.files[0];
      if (!account.value || !picked) throw new Error('Choose a bank account and a statement file.');
      if (picked.size > 1_000_000) throw new Error('Choose a statement file smaller than 1 MB.');
      const extension = picked.name.toLowerCase().split('.').at(-1);
      if (!['csv', 'ofx', 'qfx'].includes(extension)) throw new Error('Choose a CSV, OFX or QFX statement.');
      const imported = await api('bank.import', {
        bankAccount: account.value, format: extension === 'csv' ? 'csv' : 'ofx',
        content: await picked.text(), sourceLabel: picked.name, idempotencyKey: crypto.randomUUID(),
      });
      const held = imported.result.lines.filter(({ status }) => status === 'excluded').length;
      notify(`${imported.result.inserted} imported. ${imported.result.replayed} already in Books.${held ? ` ${held} in exceptions.` : ''}`);
      await bankView();
    }, true));
    content.append(upload);
  }
  if (!listed.records.length) {
    content.append(empty('No transactions in For Review.', feed ? 'New transactions appear here after a sync.' : 'Import a statement to review its lines.'));
  } else {
    const { wrap, tbody } = makeTable(['Date', 'Amount', 'Payee', 'Memo', 'Actions']);
    for (const row of listed.records) {
      const tr = el('tr');
      const actions = el('td');
      const category = el('input', 'form-control form-control-sm mb-1');
      category.placeholder = 'Category account';
      const reason = el('input', 'form-control form-control-sm mb-1');
      reason.placeholder = 'Exclude reason';
      const documentName = el('input', 'form-control form-control-sm mb-1');
      documentName.placeholder = 'Journal or payment name';
      const documentSchema = el('select', 'form-select form-select-sm mb-1');
      documentSchema.setAttribute('aria-label', 'Match to document type');
      documentSchema.append(new Option('Journal entry', 'JournalEntry'), new Option('Payment', 'Payment'));
      actions.append(
        category,
        documentSchema,
        documentName,
        reason,
        button('Add', async () => {
          await api('bank.add', {
            name: row.name,
            kind: 'journal',
            categoryAccount: category.value,
            idempotencyKey: crypto.randomUUID(),
          });
          notify('Line added.');
          await bankView();
        }, true),
        button('Match', async () => {
          await api('bank.match', {
            name: row.name,
            schema: documentSchema.value,
            documentName: documentName.value,
            idempotencyKey: crypto.randomUUID(),
          });
          notify('Line matched.');
          await bankView();
        }),
        button('Exclude', async () => {
          await api('bank.exclude', {
            name: row.name,
            reason: reason.value,
            idempotencyKey: crypto.randomUUID(),
          });
          notify('Line excluded.');
          await bankView();
        }),
      );
      if (accounts && row.amount.startsWith('-')) actions.append(bankBillPicker(row, offset));
      tr.append(
        el('td', null, row.date),
        el('td', null, row.amount),
        el('td', null, row.payee || ''),
        el('td', null, row.memo || ''),
        actions,
      );
      tbody.append(tr);
    }
    content.append(wrap);
  }
  if (offset > 0) content.append(button('Previous statement lines', () => bankView(Math.max(0, offset - limit))));
  if (offset + limit < listed.total) content.append(button('Next statement lines', () => bankView(offset + limit)));
  content.append(ownerPaidForm());
}
async function reconcileView() {
  const [listed, statements] = await Promise.all([
    api('bank.list', { limit: 200 }),
    api('bank.reconciliations', { limit: 24 }),
  ]);
  const open = listed.records.filter((row) => row.status === 'matched' || row.status === 'added');
  const content = $('content');
  content.replaceChildren(
    heading('Reconcile', 'Finish only when the statement difference is 0.00.'),
  );
  const bankAccount = el('input', 'form-control mb-2');
  bankAccount.placeholder = 'Bank account';
  bankAccount.id = 'reconcile-bank';
  const accounts = [...new Set(open.map((row) => row.bankAccount))];
  if (accounts.length === 1) bankAccount.value = accounts[0];
  const date = el('input', 'form-control mb-2');
  date.type = 'date';
  date.id = 'reconcile-date';
  const ending = el('input', 'form-control mb-2');
  ending.placeholder = 'Ending balance';
  ending.id = 'reconcile-ending';
  const statementReference = el('input', 'form-control mb-2');
  statementReference.id = 'reconcile-reference';
  const openingDate = el('input', 'form-control mb-2');
  openingDate.type = 'date';
  openingDate.id = 'reconcile-opening-date';
  const openingBalance = el('input', 'form-control mb-2');
  openingBalance.id = 'reconcile-opening-balance';
  const box = el('div');
  const checks = [];
  const allMatched = el('input', 'form-check-input');
  allMatched.type = 'checkbox';
  const allMatchedLabel = el('label', 'form-check my-2');
  allMatchedLabel.append(allMatched, el('span', 'ms-2', 'Clear all matching lines through this statement date'));
  allMatched.addEventListener('change', () => { box.hidden = allMatched.checked; });
  for (const row of open) {
    const label = el('label', 'form-check mb-1');
    const input = el('input', 'form-check-input');
    input.type = 'checkbox';
    input.checked = true;
    checks.push({ input, label, row });
    label.append(input, el('span', 'ms-2', `${row.date} ${row.amount} ${row.payee || ''}`));
    box.append(label);
  }
  content.append(
    el('label', null, 'Bank account'),
    bankAccount,
    el('label', null, 'Statement date'),
    date,
    el('label', null, 'Ending balance'),
    ending,
    el('label', null, 'Statement reference'),
    statementReference,
    el('label', null, 'First statement opening date'),
    openingDate,
    el('label', null, 'First statement opening balance'),
    openingBalance,
    allMatchedLabel,
    box,
  );
  content.append(
    button('Finish reconcile', async () => {
      await api('bank.reconcile', {
        bankAccount: bankAccount.value,
        statementDate: date.value,
        endingBalance: ending.value,
        ...(statementReference.value.trim() ? { statementReference: statementReference.value.trim() } : {}),
        ...(openingDate.value ? { openingDate: openingDate.value } : {}),
        ...(openingBalance.value.trim() ? { openingBalance: openingBalance.value.trim() } : {}),
        ...(allMatched.checked ? { allMatched: true } : {}),
        names: allMatched.checked ? [] : checks.filter(({ input, row }) =>
          input.checked && row.bankAccount === bankAccount.value && row.date <= date.value
        ).map(({ row }) => row.name),
        idempotencyKey: crypto.randomUUID(),
      });
      notify('Reconcile finished.');
      await reconcileView();
    }, true),
  );
  const showEligible = () => {
    for (const { row, label } of checks)
      label.hidden = Boolean(bankAccount.value && row.bankAccount !== bankAccount.value) ||
        Boolean(date.value && row.date > date.value);
  };
  bankAccount.addEventListener('input', showEligible);
  date.addEventListener('input', showEligible);
  showEligible();
  if (statements.length) {
    content.append(el('h2', 'mt-4', 'Approved statements'));
    const { wrap, tbody } = makeTable(['Account', 'Through', 'Ending balance', 'Outstanding', 'Approved by']);
    for (const statement of statements) {
      const row = el('tr');
      const evidence = statement.evidence;
      const outstanding = el('td', null, evidence?.outstandingTotal || '—');
      if (evidence?.outstanding.length) {
        const details = el('details');
        details.append(el('summary', null, 'View outstanding entries'));
        for (const item of evidence.outstanding)
          details.append(el('div', null, [item.date, item.referenceName, item.amount].join(' · ')));
        outstanding.append(details);
      }
      row.append(el('td', null, statement.bankAccount), el('td', null, statement.statementDate),
        el('td', null, statement.endingBalance), outstanding, el('td', null, statement.actor));
      tbody.append(row);
    }
    content.append(wrap);
  }
}
async function activity() {
  const rows = await api('audit.list');
  const content = $('content');
  content.replaceChildren(
    heading('Activity', 'A receipt for every completed accounting change.'),
  );
  if (!rows.length) {
    content.append(
      empty(
        'No changes recorded',
        'Completed changes will appear here with the responsible person or agent.',
      ),
    );
    return;
  }
  const { wrap, tbody } = makeTable(['Operation', 'Identity', 'Type', 'Time']);
  for (const r of rows) {
    const tr = el('tr');
    tr.append(
      el('td', null, r.action),
      el('td', null, r.actor),
      el('td', null, r.actorKind),
      el('td', null, r.created),
    );
    tbody.append(tr);
  }
  content.append(wrap);
}
function openingBalancesForm() {
  const section = el('details', 'mb-4');
  section.append(el('summary', 'fw-semibold', 'Import opening balances'));
  section.append(el('p', 'text-secondary my-2', 'Use a mapped CSV with sourceAccount, account, debit, and credit. Books posts one journal in a new ledger.'));
  const openingDate = el('input', 'form-control mb-2');
  openingDate.type = 'date';
  openingDate.id = 'opening-date';
  const upload = el('input', 'form-control mb-2');
  upload.type = 'file';
  upload.id = 'opening-csv';
  upload.accept = '.csv,text/csv';
  for (const [input, caption] of [[openingDate, 'Opening balance date'], [upload, 'Mapped trial balance CSV']]) {
    const label = el('label', 'form-label', caption);
    label.htmlFor = input.id;
    section.append(label, input);
  }
  const preview = el('div', 'mt-3');
  section.append(button('Preview balances', async () => {
    preview.replaceChildren();
    const file = upload.files[0];
    if (!file || !openingDate.value) throw new Error('Choose a date and mapped CSV.');
    if (file.size > 400_000) throw new Error('Choose a CSV smaller than 400 KB.');
    const input = { date: openingDate.value, sourceLabel: file.name, content: await file.text() };
    const result = await api('migration.opening.preview', input);
    const { wrap, tbody } = makeTable(['Source account', 'Books account', 'Debit', 'Credit']);
    for (const row of result.rows) {
      const line = el('tr');
      line.append(...[row.sourceAccount, row.account, row.debit, row.credit].map((value) => el('td', null, value)));
      tbody.append(line);
    }
    preview.append(wrap, el('p', 'fw-semibold', `Debits $${result.debit} · Credits $${result.credit}`));
    for (const message of [...result.warnings, ...result.issues])
      preview.append(el('p', 'text-secondary', message));
    if (result.canPost) {
      const idempotencyKey = crypto.randomUUID();
      preview.append(button('Post opening balances', async () => {
        const response = await api('migration.opening.post', { ...input, previewDigest: result.digest, idempotencyKey });
        preview.replaceChildren(link('Open posted balance journal', '#record/JournalEntry/' + encodeURIComponent(response.result.journal)));
        notify('Opening balances posted.');
      }, true));
    }
  }, true), preview);
  for (const control of [openingDate, upload])
    control.addEventListener('change', () => preview.replaceChildren());
  return section;
}

async function settings() {
  const content = $('content');
  content.replaceChildren(
    heading(
      'Company settings',
      company.name + ' · ' + company.country + ' · ' + company.currency,
    ),
  );
  if (hasGroup('admin')) content.append(openingBalancesForm());
  content.append(el('h2', 'h3', 'Closed periods'));
  const locks = await api('period.list');
  if (!locks.length)
    content.append(
      el('p', 'text-secondary', 'No accounting periods have been locked.'),
    );
  else {
    const { wrap, tbody } = makeTable(['Closed through', 'Reason', 'Closed by', 'Bank reconciliation']);
    locks.forEach((r) => {
      const tr = el('tr');
      tr.append(
        el('td', null, r.through),
        el('td', null, r.reason),
        el('td', null, r.actor),
        el('td', null, r.bankEvidence?.exception ||
          (r.bankEvidence ? String(r.bankEvidence.statements.length) + ' approved statements' : '')),
      );
      tbody.append(tr);
    });
    content.append(wrap);
  }
  if (hasGroup('admin')) {
    const form = el('form', 'books-record-form mt-4');
    const controls = recordForm([
      { name: 'through', label: 'Close through', type: 'Date', required: true },
      { name: 'reason', label: 'Reason', type: 'Text', required: true },
    ]);
    const bankException = el('textarea', 'form-control mb-2');
    bankException.id = 'period-bank-exception';
    bankException.maxLength = 500;
    const bankExceptionLabel = el('label', null, 'Bank reconciliation exception (optional)');
    bankExceptionLabel.htmlFor = bankException.id;
    const submit = el('button', 'btn', 'Close period');
    submit.type = 'submit';
    form.append(controls.root, bankExceptionLabel, bankException, submit);
    content.append(form);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (
        !confirm(
          'Lock the books through this date? This release does not support reopening a closed period.',
        )
      )
        return;
      submit.disabled = true;
      try {
        await api('period.close', {
          ...controls.read(),
          ...(bankException.value.trim() ? { bankException: bankException.value.trim() } : {}),
          idempotencyKey: crypto.randomUUID(),
        });
        notify('Period closed.');
        await route();
      } catch (e) {
        notify(e.message, true);
      } finally {
        submit.disabled = false;
      }
    });
    const yearForm = el('form', 'books-record-form mt-4');
    const yearControls = recordForm([
      { name: 'yearEnd', label: 'Year-end date', type: 'Date', required: true },
      { name: 'reason', label: 'Year-end reason', type: 'Text', required: true },
    ]);
    const yearSubmit = el('button', 'btn btn-primary', 'Close fiscal year');
    yearSubmit.type = 'submit';
    yearForm.append(
      el('h2', 'h3', 'Year-end close'),
      el(
        'p',
        'text-secondary',
        'Posts income and expense into Retained Earnings, then locks the year. This does not file a tax return.',
      ),
      yearControls.root,
      yearSubmit,
    );
    content.append(yearForm);
    yearForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (
        !confirm(
          'Close the fiscal year? This posts Retained Earnings and locks the year.',
        )
      )
        return;
      yearSubmit.disabled = true;
      try {
        await api('period.year_end', {
          ...yearControls.read(),
          idempotencyKey: crypto.randomUUID(),
        });
        notify('Fiscal year closed.');
        await route();
      } catch (e) {
        notify(e.message, true);
      } finally {
        yearSubmit.disabled = false;
      }
    });
  }
  await accountSettings(content, true);
  if (hasGroup('admin')) {
    content.append(el('h2', 'h3 mt-4', 'Users'));
    const open = el('a', 'btn btn-primary', 'Open User Management');
    open.href = '#users';
    content.append(open);
  }
}
async function accountSettings(content, nested = false) {
  if (!nested)
    content.replaceChildren(
      heading('My account', 'Change your password and manage agent tokens.'),
    );
  else content.append(el('h2', 'h3', 'My account'));
  const me = await api('me.get');
  content.append(
    el(
      'p',
      'text-secondary',
      (me.displayName || me.id) +
        ' · ' +
        (Array.isArray(me.groups) && me.groups.length ? me.groups.join(', ') : me.role),
    ),
  );
  const form = el('form', 'books-record-form mt-3');
  const current = el('input', 'form-control');
  current.type = 'password';
  current.autocomplete = 'current-password';
  current.id = 'current-password';
  const next = el('input', 'form-control');
  next.type = 'password';
  next.autocomplete = 'new-password';
  next.id = 'new-password';
  const currentLabel = el('label', 'form-label', 'Current password');
  currentLabel.htmlFor = current.id;
  const nextLabel = el('label', 'form-label', 'New password');
  nextLabel.htmlFor = next.id;
  const save = el('button', 'btn', 'Change password');
  save.type = 'submit';
  form.append(currentLabel, current, nextLabel, next, save);
  content.append(form);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    save.disabled = true;
    try {
      await api('me.changePassword', {
        currentPassword: current.value,
        newPassword: next.value,
        idempotencyKey: crypto.randomUUID(),
      });
      current.value = '';
      next.value = '';
      notify('Password changed.');
    } catch (e) {
      notify(e.message, true);
    } finally {
      save.disabled = false;
    }
  });
  const tokens = await api('me.tokens.list');
  const rows = tokens.tokens || tokens.result?.tokens || [];
  content.append(el('h3', 'h4 mt-4', 'Agent tokens'));
  if (!rows.length)
    content.append(el('p', 'text-secondary', 'No agent tokens yet.'));
  else {
    const { wrap, tbody } = makeTable(['Label', 'Role', 'Created', '']);
    rows.forEach((row) => {
      const tr = el('tr');
      tr.append(el('td', null, row.label), el('td', null, row.role), el('td', null, row.created));
      const cell = el('td');
      if (!row.revoked)
        cell.append(
          button('Revoke', async () => {
            await api('me.tokens.revoke', {
              id: row.id,
              idempotencyKey: crypto.randomUUID(),
            });
            notify('Token revoked.');
            await route();
          }),
        );
      else cell.append(el('span', 'text-secondary', 'Revoked'));
      tr.append(cell);
      tbody.append(tr);
    });
    content.append(wrap);
  }
  const mint = el('form', 'books-record-form mt-3');
  const label = el('input', 'form-control');
  label.placeholder = 'Label';
  const role = el('select', 'form-select');
  role.id = 'agent-token-role';
  const roleLabel = el('label', 'form-label', 'Token role');
  roleLabel.htmlFor = role.id;
  const roles = [
    ['submitter', 'Receipts only'],
    ['reader', 'Reader'],
    ['bookkeeper', 'Bookkeeper'],
    ['admin', 'Administrator'],
  ];
  const availableRoles = roles.slice(0, roles.findIndex(([value]) => value === me.role) + 1);
  for (const [value, text] of availableRoles) role.append(new Option(text, value));
  role.value = me.role === 'submitter' ? 'submitter' : 'reader';
  const create = el('button', 'btn', 'Create token');
  create.type = 'submit';
  mint.append(label, roleLabel, role, create);
  content.append(mint);
  mint.addEventListener('submit', async (event) => {
    event.preventDefault();
    create.disabled = true;
    try {
      const made = await api('me.tokens.create', {
        label: label.value || 'token',
        role: role.value,
        idempotencyKey: crypto.randomUUID(),
      });
      const token = made.result?.token || made.token;
      notify('Copy this token now. It is shown only once: ' + token);
      await route();
    } catch (e) {
      notify(e.message, true);
    } finally {
      create.disabled = false;
    }
  });
}
const GROUP_OPTIONS = [
  ['admin', 'Admin (owner) — see all', 'danger', 'shield'],
  ['write', 'Write — read and write books', 'warning', 'tool'],
  ['read', 'Read — reports and accounting', 'info', 'eye'],
  ['receipts', 'Receipts — expense receipts', 'primary', 'receipt'],
];
let currentUsers = [];
let deleteUserId = '';
function userGroups(user) {
  return Array.isArray(user.groups) && user.groups.length ? user.groups : [];
}
function groupColor(group) {
  return (GROUP_OPTIONS.find((item) => item[0] === group) || [])[2] || 'secondary';
}
function groupIcon(group) {
  return (GROUP_OPTIONS.find((item) => item[0] === group) || [])[3] || 'user';
}
function showModal(id) {
  const modalEl = $(id);
  if (!modalEl) return;
  const trigger = document.createElement('button');
  trigger.setAttribute('data-bs-toggle', 'modal');
  trigger.setAttribute('data-bs-target', '#' + id);
  trigger.style.display = 'none';
  document.body.appendChild(trigger);
  trigger.click();
  document.body.removeChild(trigger);
}
function hideModal(id) {
  const modalEl = $(id);
  const closeBtn = modalEl && modalEl.querySelector('[data-bs-dismiss="modal"]');
  if (closeBtn) closeBtn.click();
}
function fillGroupChecks(hostId, selected) {
  const host = $(hostId);
  host.replaceChildren();
  host.append(el('div', 'form-label', 'Groups'));
  host.append(
    el(
      'p',
      'text-secondary small',
      'A user can belong to more than one group. Access is the union of the selected groups.',
    ),
  );
  GROUP_OPTIONS.forEach(([id, label]) => {
    const wrap = el('label', 'form-check');
    const input = el('input', 'form-check-input');
    input.type = 'checkbox';
    input.name = 'groups';
    input.value = id;
    input.checked = selected.includes(id);
    wrap.append(input, document.createTextNode(' ' + label));
    host.append(wrap);
  });
}
function readGroupChecks(hostId) {
  const groups = [...$(hostId).querySelectorAll('input[name="groups"]:checked')].map(
    (input) => input.value,
  );
  return groups.length ? groups : ['receipts'];
}
function initials(name) {
  return String(name || '')
    .split(' ')
    .map((part) => part[0] || '')
    .join('')
    .slice(0, 2)
    .toUpperCase();
}
function formatLogin(value) {
  if (!value) return 'Never';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Never';
  return date.toLocaleDateString() + ' ' + date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
function mountUserModals() {
  if ($('createUserModal')) return;
  const host = el('div');
  host.id = 'user-modals';
  host.innerHTML =
    '<div class="modal modal-blur fade" id="createUserModal" tabindex="-1"><div class="modal-dialog modal-dialog-centered"><div class="modal-content"><div class="modal-header"><h5 class="modal-title">Create New User</h5><button type="button" class="btn-close" data-bs-dismiss="modal"></button></div><form id="createUserForm"><div class="modal-body"><div class="mb-3"><label class="form-label required" for="createEmail">Email</label><input type="email" class="form-control" id="createEmail" name="email" required placeholder="user@company.com"></div><div class="mb-3"><label class="form-label required" for="createDisplayName">Display Name</label><input type="text" class="form-control" id="createDisplayName" name="displayName" required placeholder="John Smith"></div><div class="mb-3"><label class="form-label required" for="createUsername">Username</label><input type="text" class="form-control" id="createUsername" name="username" required placeholder="jsmith" pattern="[A-Za-z0-9._-]+"></div><div class="mb-3"><label class="form-label required" for="createPassword">Password</label><input type="password" class="form-control" id="createPassword" name="password" required minlength="10" placeholder="Minimum 10 characters"></div><div class="mb-3" id="createGroups"></div></div><div class="modal-footer"><button type="button" class="btn" data-bs-dismiss="modal">Cancel</button><button type="submit" class="btn btn-primary" id="createUserBtn"><i class="ti ti-user-plus me-1"></i> Create User</button></div></form></div></div></div>' +
    '<div class="modal modal-blur fade" id="editUserModal" tabindex="-1"><div class="modal-dialog modal-dialog-centered"><div class="modal-content"><div class="modal-header"><h5 class="modal-title">Edit User</h5><button type="button" class="btn-close" data-bs-dismiss="modal"></button></div><form id="editUserForm"><input type="hidden" id="editUserId"><div class="modal-body"><div class="mb-3"><label class="form-label" for="editEmail">Email</label><input type="email" class="form-control" id="editEmail" disabled></div><div class="mb-3"><label class="form-label" for="editDisplayName">Display Name</label><input type="text" class="form-control" id="editDisplayName" name="displayName"></div><div class="mb-3" id="editGroups"></div><div class="mb-3"><label class="form-label" for="editStatus">Status</label><select class="form-select" id="editStatus" name="status"><option value="active">Active</option><option value="inactive">Inactive</option></select></div></div><div class="modal-footer"><button type="button" class="btn" data-bs-dismiss="modal">Cancel</button><button type="submit" class="btn btn-primary" id="editUserBtn"><i class="ti ti-device-floppy me-1"></i> Save Changes</button></div></form></div></div></div>' +
    '<div class="modal modal-blur fade" id="apiKeyModal" tabindex="-1"><div class="modal-dialog modal-dialog-centered"><div class="modal-content"><div class="modal-header"><h5 class="modal-title">API Key Generated</h5><button type="button" class="btn-close" data-bs-dismiss="modal"></button></div><div class="modal-body"><div class="alert alert-warning"><i class="ti ti-alert-triangle me-2"></i><strong>Important:</strong> Copy this API key now. It will not be shown again.</div><div class="mb-3"><label class="form-label" for="generatedApiKey">API Key</label><div class="input-group"><input type="text" class="form-control font-monospace" id="generatedApiKey" readonly><button class="btn btn-outline-secondary" type="button" id="copyApiKey"><i class="ti ti-copy"></i></button></div></div></div><div class="modal-footer"><button type="button" class="btn btn-primary" data-bs-dismiss="modal">Done</button></div></div></div></div>' +
    '<div class="modal modal-blur fade" id="deleteUserModal" tabindex="-1"><div class="modal-dialog modal-dialog-centered modal-sm"><div class="modal-content"><div class="modal-header"><h5 class="modal-title">Delete User</h5><button type="button" class="btn-close" data-bs-dismiss="modal"></button></div><div class="modal-body"><p>Are you sure you want to deactivate user <strong id="deleteUserName"></strong>?</p><p class="text-muted small">This will set their status to inactive.</p></div><div class="modal-footer"><button type="button" class="btn" data-bs-dismiss="modal">Cancel</button><button type="button" class="btn btn-danger" id="confirmDeleteBtn"><i class="ti ti-trash me-1"></i> Delete</button></div></div></div></div>';
  document.body.appendChild(host);
}
function bindUserManagement() {
  if (bindUserManagement.done) return;
  mountUserModals();
  bindUserManagement.done = true;
  $('createEmail').addEventListener('blur', () => {
    if ($('createUsername').value) return;
    const local = String($('createEmail').value || '').split('@')[0];
    $('createUsername').value = local.replace(/[^A-Za-z0-9._-]/g, '');
  });
  $('createUserForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const btn = $('createUserBtn');
    btn.disabled = true;
    try {
      await api('user.create', {
        email: $('createEmail').value,
        displayName: $('createDisplayName').value,
        username: $('createUsername').value,
        password: $('createPassword').value,
        groups: readGroupChecks('createGroups'),
        idempotencyKey: crypto.randomUUID(),
      });
      hideModal('createUserModal');
      $('createUserForm').reset();
      notify('User created. They can sign in now.');
      await route();
    } catch (e) {
      notify(e.message, true);
    } finally {
      btn.disabled = false;
    }
  });
  $('editUserForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const btn = $('editUserBtn');
    btn.disabled = true;
    try {
      await api('user.update', {
        id: $('editUserId').value,
        displayName: $('editDisplayName').value,
        groups: readGroupChecks('editGroups'),
        disabled: $('editStatus').value === 'inactive',
        idempotencyKey: crypto.randomUUID(),
      });
      hideModal('editUserModal');
      notify('User updated.');
      await route();
    } catch (e) {
      notify(e.message, true);
    } finally {
      btn.disabled = false;
    }
  });
  $('copyApiKey').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('generatedApiKey').value);
      notify('API key copied.');
    } catch (e) {
      notify(e.message, true);
    }
  });
  $('confirmDeleteBtn').addEventListener('click', async () => {
    if (!deleteUserId) return;
    const btn = $('confirmDeleteBtn');
    btn.disabled = true;
    try {
      await api('user.disable', { id: deleteUserId, idempotencyKey: crypto.randomUUID() });
      hideModal('deleteUserModal');
      notify('User deactivated.');
      await route();
    } catch (e) {
      notify(e.message, true);
    } finally {
      btn.disabled = false;
      deleteUserId = '';
    }
  });
}
async function usersView() {
  bindUserManagement();
  const listed = await api('user.list');
  currentUsers = listed.users || listed.result?.users || [];
  const filterGroup = $('filterGroup') ? $('filterGroup').value : '';
  const filterStatus = $('filterStatus') ? $('filterStatus').value : '';
  const visible = currentUsers.filter((user) => {
    const groups = userGroups(user);
    if (filterGroup && !groups.includes(filterGroup)) return false;
    if (filterStatus === 'active' && user.disabled) return false;
    if (filterStatus === 'inactive' && !user.disabled) return false;
    return true;
  });
  const header = heading('User Management', currentUsers.length + ' users registered');
  const btnList = el('div', 'btn-list');
  const refresh = el('button', 'btn btn-outline-primary', 'Refresh');
  refresh.type = 'button';
  refresh.addEventListener('click', () => route());
  const create = el('button', 'btn btn-primary', 'New User');
  create.type = 'button';
  create.addEventListener('click', () => {
    $('createUserForm').reset();
    fillGroupChecks('createGroups', ['receipts']);
    showModal('createUserModal');
  });
  btnList.append(refresh, create);
  header.append(btnList);
  const stats = el('div', 'row row-deck row-cards mb-3');
  [
    ['Total Users', currentUsers.length, 'ti-users', 'text-primary', 'Registered in system'],
    [
      'Admins',
      currentUsers.filter((user) => userGroups(user).includes('admin')).length,
      'ti-shield',
      'text-danger',
      'Full access',
    ],
    [
      'Write',
      currentUsers.filter((user) => userGroups(user).includes('write')).length,
      'ti-tool',
      'text-warning',
      'Read and write books',
    ],
    [
      'Read',
      currentUsers.filter((user) => userGroups(user).includes('read')).length,
      'ti-eye',
      'text-info',
      'Reports and accounting',
    ],
  ].forEach(([label, count, icon, color, note]) => {
    const col = el('div', 'col-sm-6 col-lg-3');
    const card = el('div', 'card');
    const body = el('div', 'card-body');
    const top = el('div', 'd-flex align-items-center');
    top.append(el('div', 'subheader', label));
    const iconWrap = el('div', 'ms-auto lh-1');
    iconWrap.append(el('i', 'ti ' + icon + ' ' + color));
    top.append(iconWrap);
    body.append(top, el('div', 'h1 mb-3', String(count)), el('div', 'text-muted small', note));
    card.append(body);
    col.append(card);
    stats.append(col);
  });
  const card = el('div', 'card');
  const cardHeader = el('div', 'card-header');
  cardHeader.append(el('h3', 'card-title', 'Users'));
  const filters = el('div', 'card-actions');
  const filterRow = el('div', 'row g-2');
  const groupCol = el('div', 'col-auto');
  const groupSelect = el('select', 'form-select form-select-sm');
  groupSelect.id = 'filterGroup';
  groupSelect.append(new Option('All Groups', ''));
  GROUP_OPTIONS.forEach(([id, label]) => groupSelect.append(new Option(label, id)));
  groupSelect.value = filterGroup;
  groupSelect.addEventListener('change', () => usersView());
  groupCol.append(groupSelect);
  const statusCol = el('div', 'col-auto');
  const statusSelect = el('select', 'form-select form-select-sm');
  statusSelect.id = 'filterStatus';
  statusSelect.append(new Option('All Status', ''), new Option('Active', 'active'), new Option('Inactive', 'inactive'));
  statusSelect.value = filterStatus;
  statusSelect.addEventListener('change', () => usersView());
  statusCol.append(statusSelect);
  filterRow.append(groupCol, statusCol);
  filters.append(filterRow);
  cardHeader.append(filters);
  const tableWrap = el('div', 'table-responsive');
  const table = el('table', 'table table-vcenter card-table table-hover');
  const thead = el('thead');
  const headRow = el('tr');
  ['User', 'Email', 'Groups', 'Status', 'Last Login', 'Actions'].forEach((label, index) => {
    const th = el('th', index === 5 ? 'w-1' : null, label);
    headRow.append(th);
  });
  thead.append(headRow);
  const tbody = el('tbody');
  if (!visible.length) {
    const emptyRow = el('tr');
    const cell = el('td', 'text-center text-muted py-4', 'No users found');
    cell.colSpan = 6;
    emptyRow.append(cell);
    tbody.append(emptyRow);
  }
  visible.forEach((user) => {
    const tr = el('tr');
    const who = el('td');
    const wrap = el('div', 'd-flex align-items-center');
    const avatar = el(
      'span',
      'avatar avatar-sm bg-' + groupColor(userGroups(user)[0] || 'receipts') + '-lt me-2',
      initials(user.displayName || user.id),
    );
    const names = el('div');
    names.append(el('div', 'font-weight-medium', user.displayName || user.id));
    names.append(el('div', 'text-muted small', user.id));
    wrap.append(avatar, names);
    who.append(wrap);
    const groupsCell = el('td');
    userGroups(user).forEach((group) => {
      const badge = el('span', 'badge bg-' + groupColor(group) + '-lt me-1');
      badge.append(el('i', 'ti ti-' + groupIcon(group) + ' me-1'), document.createTextNode(group));
      groupsCell.append(badge);
    });
    const status = el('span', 'badge bg-' + (user.disabled ? 'secondary' : 'success'));
    status.textContent = user.disabled ? 'inactive' : 'active';
    const actions = el('td');
    const list = el('div', 'btn-list flex-nowrap');
    const edit = el('button', 'btn btn-sm btn-ghost-primary');
    edit.type = 'button';
    edit.title = 'Edit';
    edit.append(el('i', 'ti ti-edit'));
    edit.addEventListener('click', () => {
      $('editUserId').value = user.id;
      $('editEmail').value = user.email || '';
      $('editDisplayName').value = user.displayName || user.id;
      $('editStatus').value = user.disabled ? 'inactive' : 'active';
      fillGroupChecks('editGroups', userGroups(user).length ? userGroups(user) : ['receipts']);
      showModal('editUserModal');
    });
    const key = el('button', 'btn btn-sm btn-ghost-warning');
    key.type = 'button';
    key.title = 'Generate API Key';
    key.append(el('i', 'ti ti-key'));
    key.addEventListener('click', async () => {
      if (!confirm('Generate a new API key? This does not revoke earlier keys.')) return;
      try {
        const made = await api('user.createToken', {
          id: user.id,
          label: 'api-key',
          idempotencyKey: crypto.randomUUID(),
        });
        $('generatedApiKey').value = made.result?.token || made.token || '';
        showModal('apiKeyModal');
      } catch (e) {
        notify(e.message, true);
      }
    });
    const del = el('button', 'btn btn-sm btn-ghost-danger');
    del.type = 'button';
    del.title = 'Delete';
    del.append(el('i', 'ti ti-trash'));
    del.disabled = !!user.disabled;
    del.addEventListener('click', () => {
      deleteUserId = user.id;
      $('deleteUserName').textContent = user.displayName || user.id;
      showModal('deleteUserModal');
    });
    list.append(edit, key, del);
    actions.append(list);
    tr.append(
      who,
      el('td', null, user.email || ''),
      groupsCell,
      (() => {
        const cell = el('td');
        cell.append(status);
        return cell;
      })(),
      el('td', 'text-muted', formatLogin(user.lastLogin)),
      actions,
    );
    tbody.append(tr);
  });
  table.append(thead, tbody);
  tableWrap.append(table);
  const footer = el('div', 'card-footer d-flex align-items-center');
  const counts = el('p', 'm-0 text-muted');
  counts.append(
    document.createTextNode('Showing '),
    el('span', null, String(visible.length)),
    document.createTextNode(' of '),
    el('span', null, String(currentUsers.length)),
    document.createTextNode(' users'),
  );
  footer.append(counts);
  card.append(cardHeader, tableWrap, footer);
  $('content').replaceChildren(header, stats, card);
}
const receiptFundingLabels = {
  cash: 'Company bank or cash',
  card: 'Company card',
  ownerAdvance: 'Owner advance',
  employeePayable: 'Employee reimbursement',
};

function receiptFundingForm(funding) {
  const details = el('details', 'my-3');
  details.append(el('summary', null, 'Receipt funding accounts'));
  const fields = recordForm(Object.keys(receiptFundingLabels).map((kind) => ({
    name: kind, label: receiptFundingLabels[kind], type: 'Select',
    options: funding.eligible[kind].map((account) => ({ value: account, label: account })),
  })), funding.configured);
  details.append(fields.root, button('Save funding accounts', async () => {
    const values = Object.fromEntries(Object.entries(fields.read()).map(([kind, account]) => [kind, account || null]));
    await api('expense.funding.configure', { ...values, idempotencyKey: crypto.randomUUID() });
    notify('Receipt funding accounts saved.');
    await receiptsView();
  }, true));
  return details;
}

function receiptReview(row, funding) {
  const label = row.documentKind === 'bill' ? 'Edit bill' : row.documentKind === 'receipt' ? 'Edit receipt' : 'Review payment status';
  const panel = el('tr');
  panel.id = 'intake-' + row.id;
  panel.hidden = true;
  const cell = el('td');
  cell.colSpan = 6;
  panel.append(cell);
  const toggle = button(label, () => {
    panel.hidden = !panel.hidden;
    toggle.setAttribute('aria-expanded', String(!panel.hidden));
  });
  toggle.classList.add('btn-sm');
  toggle.setAttribute('aria-controls', panel.id);
  toggle.setAttribute('aria-expanded', 'false');
  const kind = fieldInput({
    name: 'documentKind', label: 'Payment status', type: 'Select',
    options: [
      { value: 'unknown', label: 'I need to check' },
      { value: 'receipt', label: 'Paid receipt' },
      { value: 'bill', label: 'Unpaid vendor bill' },
    ],
  }, row.documentKind);
  const intake = recordForm([
    { name: 'vendor', label: 'Vendor or supplier', type: 'Data' },
    { name: 'date', label: 'Document date', type: 'Date' },
    { name: 'total', label: 'Total', type: 'Data' },
    { name: 'currency', label: 'Currency', type: 'Select', options: [
      { value: 'USD', label: 'USD' },
      ...(row.currency && row.currency !== 'USD' ? [{ value: row.currency, label: row.currency }] : []),
    ] },
    { name: 'tax', label: 'Tax included in total', type: 'Data' },
    { name: 'summary', label: 'Description', type: 'Text' },
  ], row);
  const billFields = recordForm([
    { name: 'invoiceNumber', label: 'Vendor invoice number', type: 'Data' },
    { name: 'dueDate', label: 'Due date', type: 'Date' },
  ], row);
  const category = funding && fieldInput({
    name: 'suggestedAccount', label: 'Expense account', type: 'Select',
    options: funding.categories.map((account) => ({ value: account, label: account })),
  }, row.suggestedAccount);
  const paidWith = funding && fieldInput({
    name: 'funding', label: 'Paid with', type: 'Select',
    options: Object.entries(receiptFundingLabels).filter(([key]) => funding.configured[key])
      .map(([value, label]) => ({ value, label })),
  }, row.funding || { personal: 'ownerAdvance', company: 'cash' }[row.howPaid]);
  const proposal = el('div', 'mt-2');
  let revision = 0;
  const form = el('div', 'books-record-form p-3');
  form.append(kind.wrap, intake.root, billFields.root);
  if (funding) form.append(category.wrap, paidWith.wrap);
  const preview = funding && button('Save and preview', async () => {
    proposal.replaceChildren();
    const requested = revision;
    await save();
    const review = await api('expense.draft.preview', { id: row.id });
    if (requested !== revision || review.expectedUpdated !== updated) return;
    showIntakeProposal(proposal, review, row);
  }, true);
  function showFields() {
    const current = kind.read();
    billFields.root.hidden = current === 'unknown';
    const due = billFields.root.querySelector('[name="dueDate"]').closest('.mb-3');
    due.hidden = current !== 'bill';
    if (paidWith) paidWith.wrap.hidden = current !== 'receipt';
    if (preview) preview.hidden = current === 'unknown';
  }
  kind.input.addEventListener('change', showFields);
  const clearPreview = () => {
    revision += 1;
    proposal.replaceChildren();
  };
  form.addEventListener('input', clearPreview);
  form.addEventListener('change', clearPreview);
  showFields();
  let updated = row.updated;
  let saving = false;
  async function save() {
    if (saving) throw new Error('Wait for the current save to finish.');
    saving = true;
    try {
      const documentKind = kind.read();
      const { date, total, tax, currency, ...values } = intake.read();
      const edited = await api('expense.draft.update', {
        ...values, documentKind,
        ...(date ? { date } : {}),
        ...(total ? { total: intakeUSD(total) } : {}),
        tax: intakeUSD(tax || '0'),
        ...(currency === 'USD' ? { currency } : {}),
        ...(documentKind === 'unknown' ? {} : {
          invoiceNumber: billFields.read().invoiceNumber,
          ...(documentKind === 'bill' ? { dueDate: billFields.read().dueDate } : {}),
        }),
        ...(category?.read() ? { suggestedAccount: category.read() } : {}),
        ...(paidWith && documentKind === 'receipt' ? { funding: paidWith.read() || null } : {}),
        expectedUpdated: updated, id: row.id, idempotencyKey: crypto.randomUUID(),
      });
      updated = edited.result.updated;
    } finally {
      saving = false;
    }
  }
  const source = el('aside', 'col-xl-5');
  const sourceData = el('div', 'card card-body');
  const sourceText = el('pre', 'text-wrap overflow-auto mb-2');
  sourceText.style.maxHeight = '28rem';
  const files = el('div', 'd-flex flex-wrap gap-2');
  sourceData.append(el('h3', 'h4', 'Source document'), sourceText, files);
  source.append(sourceData);
  const fieldsColumn = el('div', 'col-xl-7');
  let loaded = false;
  async function readSource() {
    if (loaded) return;
    const original = await api('expense.draft.get', { id: row.id });
    sourceText.textContent = original.sourceText || 'This email has no readable text.';
    if (original.originalAvailable) files.append(button('Download original email', async () => {
      downloadIntakeFile(await api('mail.intake.original', { messageId: row.messageId }));
    }));
    for (const file of original.attachments || [])
      files.append(button(file.filename, async () => {
        downloadIntakeFile(await api('evidence.get', { id: file.id }));
      }));
    loaded = true;
  }
  toggle.addEventListener('click', () => {
    if (!panel.hidden) void readSource().catch((error) => notify(error.message, true));
  });
  const actions = el('div', 'd-flex flex-wrap gap-2');
  actions.append(button('Save changes', async () => {
    await save();
    notify('Draft changes saved.');
    await receiptsView();
  }, !preview));
  if (preview) actions.append(preview);
  form.append(actions, proposal);
  if (row.intakeNote) fieldsColumn.append(el('p', 'alert alert-warning mb-2', row.intakeNote));
  fieldsColumn.append(form);
  const layout = el('div', 'row g-3 p-2');
  layout.append(fieldsColumn, source);
  cell.append(layout);
  return { toggle, panel };
}

function downloadIntakeFile(file) {
  const bytes = Uint8Array.from(atob(file.contentBase64), (character) => character.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  const download = el('a');
  download.href = url;
  download.download = file.filename;
  download.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function intakeUSD(value) {
  const clean = String(value).trim().replace(/(\.\d{2})0+$/, '$1');
  if (!/^\d+(\.\d{1,2})?$/.test(clean)) throw new Error('Enter dollars and up to two decimal places.');
  const [dollars, cents = ''] = clean.split('.');
  return dollars.replace(/^0+(?=\d)/, '') + '.' + cents.padEnd(2, '0');
}

function showIntakeProposal(proposal, review, row) {
  if (review.existingBill) {
    const name = review.existingBill.name;
    proposal.append(
      link('Open existing bill ' + name, '#record/PurchaseInvoice/' + encodeURIComponent(name), 'btn'),
      button('Attach to existing bill', async () => {
        await api('expense.draft.linkBill', {
          id: row.id, billName: name, expectedUpdated: review.expectedUpdated, idempotencyKey: crypto.randomUUID(),
        });
        notify('Document attached to the existing bill.');
        await receiptsView();
      }, true),
    );
    return;
  }
  if (review.bill) {
    const bill = review.bill;
    const list = el('dl');
    for (const [label, value] of [
      ['Supplier', bill.supplier], ['Vendor invoice number', bill.invoiceNumber],
      ['Invoice date', bill.date], ['Due date', bill.dueDate], ['Amount due', 'USD ' + bill.total],
      ['Expense account', bill.category], ['Payable account', bill.account],
    ]) list.append(el('dt', null, label), el('dd', null, value));
    proposal.append(list);
    if (bill.createSupplier) proposal.append(el('p', null, 'Approval will create this supplier.'));
  } else {
    const { wrap, tbody } = makeTable(['Account', 'Debit', 'Credit']);
    for (const entry of review.journal.accounts) {
      const line = el('tr');
      line.append(...[entry.account, entry.debit, entry.credit].map((value) => el('td', null, value)));
      tbody.append(line);
    }
    proposal.append(wrap);
  }
  const reason = el('textarea', 'form-control my-2');
  if (review.duplicates.length) {
    proposal.append(el('p', null, 'Possible duplicates: ' + review.duplicates.map(({ schema, name }) => schema + ' ' + name).join(', ')));
    reason.placeholder = 'Why this is a separate transaction';
    reason.setAttribute('aria-label', reason.placeholder);
    proposal.append(reason);
  }
  proposal.append(button(review.bill ? 'Approve and post bill' : 'Approve and post', async () => {
    await api('expense.draft.accept', {
      id: row.id, expectedUpdated: review.expectedUpdated,
      ...(reason.value.trim() ? { duplicateReason: reason.value.trim() } : {}),
      idempotencyKey: crypto.randomUUID(),
    });
    notify(review.bill ? 'Bill posted to Accounts Payable.' : 'Receipt posted.');
    await receiptsView();
  }, true));
}

function receiptIntakeStatus(jobs) {
  const panel = el('details', 'my-3');
  panel.append(el('summary', 'fw-semibold', `Processing and failed documents (${jobs.total})`));
  const { wrap, tbody } = makeTable(['Email', 'Status', 'Attempts', 'Actions']);
  async function loadPage(page) {
    const list = await api('mail.intake.list', { offset: page, limit: 25 });
    render(list);
  }
  const navigation = el('div');
  function render(list) {
    tbody.replaceChildren();
    for (const job of list.records) {
      const actions = el('td', 'd-flex gap-2');
      if (job.originalAvailable) actions.append(button('Original email', async () => {
        downloadIntakeFile(await api('mail.intake.original', { messageId: job.messageId }));
      }));
      if (['retry', 'failed'].includes(job.state) && (job.originalAvailable || !job.error?.includes('exceeds 12 MB')))
        actions.append(button('Retry extraction', async () => {
        await api('mail.intake.retry', { messageId: job.messageId, idempotencyKey: crypto.randomUUID() });
        notify('Document queued for extraction.');
        await loadPage(list.offset);
      }));
      const tr = el('tr');
      const status = el('td', null, {
        queued: 'Queued', processing: 'Processing', retry: 'Waiting to retry', failed: 'Needs attention',
      }[job.state]);
      if (job.error) status.append(el('div', 'text-secondary small', job.error));
      tr.append(el('td', null, job.subject || 'Forwarded document'), status, el('td', null, job.attempts), actions);
      tbody.append(tr);
    }
    navigation.replaceChildren(button('Refresh status', () => loadPage(list.offset)));
    if (list.offset > 0) navigation.append(button('Previous jobs', () => loadPage(list.offset - list.limit)));
    if (list.offset + list.limit < list.total) navigation.append(button('Next jobs', () => loadPage(list.offset + list.limit)));
  }
  render(jobs);
  panel.append(wrap, navigation);
  return panel;
}

function routineBillRules(funding) {
  const panel = el('details', 'my-3');
  panel.append(el('summary', null, 'Routine bill approval rules'));
  const body = el('div', 'my-2');
  panel.append(body);
  async function loadRules() {
    body.replaceChildren();
    const { suppliers, rules } = await api('expense.bill.rules');
    const supplier = fieldInput({ name: 'supplier', label: 'Existing supplier', type: 'Select', options: suppliers });
    const category = fieldInput({ name: 'category', label: 'Expense account', type: 'Select', options: funding.categories });
    const maximum = fieldInput({ name: 'maximum', label: 'Maximum per bill (USD)', type: 'Currency' });
    const grid = el('div', 'row');
    grid.append(supplier.wrap, category.wrap, maximum.wrap);
    supplier.input.addEventListener('change', () => {
      const existing = rules.find((rule) => rule.supplier === supplier.read());
      category.input.value = existing?.category || '';
      maximum.input.value = existing?.maximum || '';
    });
    body.append(grid, button('Save approval rule', async () => {
      if (!supplier.read() || !category.read()) throw new Error('Choose a supplier and an expense account.');
      const amount = intakeUSD(maximum.read());
      const existing = rules.find((rule) => rule.supplier === supplier.read());
      await api('expense.bill.rule.save', {
        supplier: supplier.read(), category: category.read(), maximum: amount,
        expectedUpdated: existing?.updated || null, idempotencyKey: crypto.randomUUID(),
      });
      notify(amount === '0.00' ? 'Approval rule disabled.' : 'Approval rule saved.');
      await loadRules();
    }, true), el('p', 'text-secondary mt-2', 'Set the maximum to 0 to disable a rule.'));
  }
  panel.addEventListener('toggle', () => {
    if (panel.open) loadRules().catch((error) => notify(error.message, true));
  }, { once: true });
  return panel;
}

function routineBillBatch() {
  const panel = el('details', 'my-3');
  panel.append(el('summary', 'fw-semibold', 'Approve routine bills'));
  const body = el('div', 'my-2');
  panel.append(body);
  panel.addEventListener('toggle', () => {
    if (!panel.open) return;
    void (async () => {
      const { records } = await api('expense.bill.batch.list');
      const selected = new Map();
      const { wrap, tbody } = makeTable(['Approve', 'Supplier', 'Invoice', 'Total (USD)', 'Due date']);
      for (const bill of records) {
        const check = el('input', 'form-check-input');
        check.type = 'checkbox';
        check.setAttribute('aria-label', `Approve ${bill.supplier} ${bill.invoiceNumber}`);
        check.addEventListener('change', () => {
          if (check.checked) selected.set(bill.id, {
            id: bill.id, expectedUpdated: bill.expectedUpdated, ruleUpdated: bill.ruleUpdated,
          });
          else selected.delete(bill.id);
        });
        const cell = el('td');
        cell.append(check);
        const row = el('tr');
        row.append(cell, ...[bill.supplier, bill.invoiceNumber, bill.total, bill.dueDate]
          .map((value) => el('td', null, value)));
        tbody.append(row);
      }
      body.replaceChildren(...(records.length ? [wrap, button('Post selected bills', async () => {
        if (!selected.size || selected.size > 20) throw new Error('Select between one and 20 bills.');
        const posted = await api('expense.bill.batch.approve', {
          selected: [...selected.values()], idempotencyKey: crypto.randomUUID(),
        });
        const count = posted.result.records.length;
        notify(`${count} ${count === 1 ? 'bill' : 'bills'} posted.`);
        await receiptsView();
      }, true)] : [el('p', 'text-secondary', 'No bills meet the active approval rules.')]));
    })().catch((error) => notify(error.message, true));
  });
  return panel;
}

async function receiptsView({ openOnly = false, offset = 0 } = {}) {
  const review = hasGroup('write') || hasGroup('admin');
  const [listed, jobs, metrics] = await Promise.all([
    api('expense.draft.list', { limit: 50, offset, openOnly }),
    review ? api('mail.intake.list', { limit: 25 }) : null,
    review ? api('mail.intake.metrics') : null,
  ]);
  const content = $('content');
  const head = heading('Receipts', company.forwardingAddress
    ? 'Forward one paid receipt or unpaid vendor bill per email to ' + company.forwardingAddress + '.'
    : 'Email forwarding is disabled. Ask your administrator to connect your Books inbox.');
  if (review) head.append(link('Accounts Payable', '#reports/AgedPayables', 'btn'));
  content.replaceChildren(head);
  const funding = review ? await api('expense.funding.get') : null;
  if (funding && hasGroup('admin')) content.append(receiptFundingForm(funding), routineBillRules(funding));
  if (review) content.append(routineBillBatch());
  if (jobs?.total) content.append(receiptIntakeStatus(jobs));
  if (metrics) {
    const parts = [`${metrics.approved} completed`, `${metrics.corrected} corrected`];
    if (metrics.averageReviewMinutes !== null) parts.push(`${metrics.averageReviewMinutes} min average review`);
    if (metrics.possibleDuplicates) parts.push(`${metrics.possibleDuplicates} possible duplicates`);
    content.append(el('p', 'text-secondary small mt-3', 'Last 30 days · ' + parts.join(' · ')));
  }
  const filters = el('div', 'd-flex gap-2 my-2');
  filters.append(
    button('All documents', () => receiptsView(), !openOnly),
    button('Open drafts', () => receiptsView({ openOnly: true }), openOnly),
  );
  content.append(filters);
  if (!listed.records.length) {
    content.append(empty(openOnly ? 'No open drafts' : 'No receipts or bills yet', 'Forwarded documents appear here after the inbox reads them.'));
    return;
  }
  const { wrap, tbody } = makeTable(['Date', 'Vendor', 'Type', 'Total', 'Status', '']);
  for (const row of listed.records) {
    const tr = el('tr');
    const action = el('td', 'text-end');
    let editor;
    if ((review || hasGroup('receipts')) && !['posted', 'rejected', 'withdrawn'].includes(row.status)) {
      editor = receiptReview(row, funding);
      action.append(editor.toggle);
    }
    else if (row.postedName && review)
      action.append(link(row.postedName, '#record/' + row.postedSchema + '/' + encodeURIComponent(row.postedName)));
    tr.append(
      el('td', null, row.date || '—'),
      el('td', null, row.vendor || '—'),
      el('td', null, { receipt: 'Paid receipt', bill: 'Vendor bill', unknown: 'Payment status unknown' }[row.documentKind]),
      el('td', null, row.total ? (row.currency || 'Currency to confirm') + ' ' + row.total : '—'),
      el('td', null, {
        extracted: 'Ready for review', needs_fix: 'Needs review', duplicate: 'Possible duplicate',
        posted: 'Posted', rejected: 'Rejected', withdrawn: 'Withdrawn',
      }[row.status] || row.status),
      action,
    );
    tbody.append(tr);
    if (editor) tbody.append(editor.panel);
  }
  content.append(wrap);
  if (offset > 0)
    content.append(button('Previous documents', () => receiptsView({ openOnly, offset: Math.max(0, offset - 50) })));
  if (offset + listed.limit < listed.total)
    content.append(button('Next documents', () => receiptsView({ openOnly, offset: offset + listed.limit })));
}
async function route() {
  if (!company) return;
  if (!closeWorkbookView()) return;
  const generation = ++routeGeneration;
  const [view = 'overview', arg, name, subview, page] = location.hash.slice(1).split('/');
  const activeNav = ['records', 'record', 'new'].includes(view) ? arg : view || 'overview';
  document.querySelectorAll('[data-nav]').forEach((link) => {
    const current = link.dataset.nav === activeNav;
    link.classList.toggle('active', current);
    if (current) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  document.querySelectorAll('[data-nav-group]').forEach((group) => {
    const current = Boolean(group.querySelector('[aria-current="page"]:not([hidden])'));
    group.querySelector('.dropdown-toggle').classList.toggle('active', current);
  });
  try {
    if (!company.configured && view !== 'model-usage') return await setupView();
    if (view === 'records') await records(arg);
    else if (view === 'record') await recordView(arg, decodeURIComponent(name));
    else if (view === 'new' && arg === 'Payment' && name) await billPaymentView(decodeURIComponent(name));
    else if (view === 'new') await recordView(arg);
    else if (view === 'reports') await reportsView(arg);
    else if (view === 'planning' && canSeeBooks()) {
      if (arg === 'workbook' && subview === 'compare')
        await comparePlanningWorkbooks(name, Number(page ?? 0), generation);
      else if (arg === 'workbook' && ['actuals', 'mapping', 'history', 'reports', 'review'].includes(subview))
        await workbookCycleView(name, subview, page, generation);
      else if (arg === 'workbook') await openPlanningWorkbook(name, generation);
      else await planningView(arg, name, generation);
    }
    else if (view === 'inbox') await inboxView();
    else if (view === 'bank') await bankView();
    else if (view === 'reconcile') await reconcileView();
    else if (view === 'connections') await connections();
    else if (view === 'model-usage') {
      if (!hasGroup('admin')) location.hash = '#overview';
      else await modelUsageView(arg, name, generation);
    }
    else if (view === 'activity') await activity();
    else if (view === 'users') {
      if (!hasGroup('admin')) location.hash = '#overview';
      else await usersView();
    }
    else if (view === 'settings') await settings();
    else if (view === 'account') await accountSettings($('content'));
    else if (view === 'receipts') await receiptsView();
    else await overview();
  } catch (e) {
    if (generation === routeGeneration) {
      const error = el('div', 'books-error');
      error.append(
        el('h1', 'h3', 'Unable to load this view'),
        el('p', null, e.message),
        button('Try again', route),
      );
      $('content').replaceChildren(error);
    }
  }
}
async function boot() {
  try {
    const authPolicy = await fetch('/api/auth-policy');
    publicSignup = authPolicy.ok && (await authPolicy.json()).publicSignup === true;
    if (
      location.hash.startsWith('#accept/') ||
      location.hash === '#forgot' ||
      location.hash.startsWith('#reset/')
    ) {
      showLogin();
      return;
    }
    const session = await fetch('/api/session');
    if (!session.ok) throw new Error('Sign in required');
    const data = await session.json();
    csrf = data.csrf || '';
    company = await api('company.status');
    if (!canSeeBooks()) schemas = [];
    else schemas = await api('schema.list');
    $('login').hidden = true;
    $('app').hidden = false;
    $('sign-out').hidden = false;
    $('company-label').textContent = company.name;
    $('books-home').href = receiptsOnly() ? '#receipts' : '#overview';
    applyNav();
    if (
      receiptsOnly() &&
      !['receipts', 'account'].includes(location.hash.slice(1).split('/')[0])
    )
      location.hash = '#receipts';
    await route();
  } catch (e) {
    showLogin();
  }
}
$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = $('login-btn');
  submit.disabled = true;
  showAuthError('login-error', '');
  try {
    const response = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: $('login-email').value,
        password: $('login-password').value,
        remember: $('login-remember').checked,
      }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error?.message || 'Sign in failed');
    csrf = result.csrf || '';
    $('login-email').value = '';
    $('login-password').value = '';
    if (location.hash === '#login' || location.hash === '#signup') location.hash = '#overview';
    await boot();
  } catch (e) {
    showAuthError('login-error', e.message);
  } finally {
    submit.disabled = false;
  }
});
$('signup-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = $('signup-btn');
  submit.disabled = true;
  showAuthError('signup-error', '');
  try {
    if ($('signup-password').value !== $('signup-confirm').value)
      throw new Error('Passwords do not match');
    if (!$('signup-agree').checked)
      throw new Error('Agree to create a receipts account to continue');
    const response = await fetch('/api/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        displayName: $('signup-name').value,
        email: $('signup-email').value,
        password: $('signup-password').value,
      }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error?.message || 'Sign up failed');
    csrf = result.csrf || '';
    location.hash = '#receipts';
    await boot();
  } catch (e) {
    showAuthError('signup-error', e.message);
  } finally {
    submit.disabled = false;
  }
});
$('toggle-login-password').addEventListener('click', (event) => {
  event.preventDefault();
  toggleSecret('login-password');
});
$('toggle-signup-password').addEventListener('click', (event) => {
  event.preventDefault();
  toggleSecret('signup-password');
});
$('forgot-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = $('forgot-btn');
  submit.disabled = true;
  showAuthError('forgot-error', '');
  const email = $('forgot-email').value.trim();
  try {
    const response = await fetch('/api/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error?.message || 'Could not send the reset link');
    $('forgot-sent-email').textContent = email;
    $('forgot-form').hidden = true;
    $('forgot-success').hidden = false;
  } catch (e) {
    showAuthError('forgot-error', e.message);
  } finally {
    submit.disabled = false;
  }
});
$('reset-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = $('reset-btn');
  submit.disabled = true;
  showAuthError('reset-error', '');
  try {
    const token = decodeURIComponent(location.hash.slice('#reset/'.length));
    if (!token) throw new Error('This reset link is invalid or has expired');
    if ($('reset-password').value !== $('reset-confirm').value)
      throw new Error('Passwords do not match');
    const response = await fetch('/api/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token,
        password: $('reset-password').value,
      }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error?.message || 'Password reset failed');
    $('reset-password').value = '';
    $('reset-confirm').value = '';
    $('reset-form').hidden = true;
    $('reset-success').hidden = false;
  } catch (e) {
    showAuthError('reset-error', e.message);
  } finally {
    submit.disabled = false;
  }
});
$('accept-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = event.target.querySelector('button');
  submit.disabled = true;
  $('accept-error').textContent = '';
  try {
    const token = location.hash.slice('#accept/'.length);
    const response = await fetch('/api/invitations/accept', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token,
        password: $('accept-password').value,
        displayName: $('accept-name').value,
      }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error?.message || 'Accept failed');
    if (result.verificationRequired) {
      history.replaceState(null, '', '#forgot');
      showLogin();
      if (result.verificationSent) {
        $('forgot-form').hidden = true;
        $('forgot-success').hidden = false;
      } else {
        notify('Use the password reset form to verify your work email.');
      }
      return;
    }
    csrf = result.csrf || '';
    location.hash = '#receipts';
    await boot();
  } catch (e) {
    $('accept-error').textContent = e.message;
  } finally {
    submit.disabled = false;
  }
});
$('sign-out').addEventListener('click', async () => {
  await fetch('/api/logout', {
    method: 'POST',
    headers: { 'X-CSRF-Token': csrf },
  });
  company = undefined;
  csrf = '';
  showLogin();
});
const navigation = $('books-navigation');
navigation.addEventListener('click', (event) => {
  if (!event.target.closest('[data-nav]')) return;
  const toggle = $('books-navbar').querySelector('.navbar-toggler');
  if (toggle.getAttribute('aria-expanded') !== 'true' || !toggle.getClientRects().length) return;
  const collapse = window.tabler.Collapse.getInstance(navigation);
  if (navigation.classList.contains('collapsing')) {
    navigation.addEventListener('shown.bs.collapse', () => collapse?.hide(), { once: true });
  } else {
    collapse?.hide();
  }
  $('content').focus();
});
window.addEventListener('hashchange', () => {
  if (!company) showLogin();
  else void route();
});
void boot();
