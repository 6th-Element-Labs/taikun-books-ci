'use strict';

const cycleDollarFormat = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
});
const cyclePercentFormat = new Intl.NumberFormat('en-US', {
  style: 'percent',
  maximumFractionDigits: 1,
});
const statementLabels = {
  income: 'Profit and loss',
  balance: 'Balance sheet',
  cashflow: 'Cash flow',
};
const postingReferences = new Set([
  'JournalEntry',
  'SalesInvoice',
  'PurchaseInvoice',
  'Payment',
]);

function cycleMoney(value) {
  return value == null ? '—' : cycleDollarFormat.format(value);
}

function cyclePercent(value) {
  return value == null ? '—' : cyclePercentFormat.format(value);
}

function cycleSelect(parent, label, options, selected, multiple = false) {
  const select = el('select', 'form-select');
  select.setAttribute('aria-label', label);
  select.multiple = multiple;
  if (multiple) select.size = 4;
  for (const [value, name] of options) {
    const option = el('option', null, name);
    option.value = value;
    option.selected = multiple ? selected.includes(value) : selected === value;
    select.append(option);
  }
  const wrapper = el('label', 'd-block');
  wrapper.append(el('span', 'form-label', label), select);
  parent.append(wrapper);
  return select;
}

function planningMonthList(mapping) {
  const [year, month] = mapping.startMonth.split('-').map(Number);
  return Array.from({ length: mapping.months }, (_, i) =>
    new Date(Date.UTC(year, month - 1 + i, 1)).toISOString().slice(0, 7),
  );
}

function planningToday() {
  const today = new Date();
  return today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0');
}

function cycleNav(id, active) {
  const nav = el('nav', 'd-flex gap-2 flex-wrap mb-3');
  nav.setAttribute('aria-label', 'Workbook planning');
  for (const [part, label] of [
    ['', 'Spreadsheet'],
    ['/actuals', 'Actuals vs plan'],
    ['/mapping', 'Ledger mapping'],
    ['/history', 'Version history'],
    ['/reports', 'Statements & board'],
  ]) {
    const item = link(
      label,
      workbookPath + id + part,
      'btn btn-sm' + (part === '/' + active ? ' btn-primary' : ''),
    );
    if (part === '/' + active) item.setAttribute('aria-current', 'page');
    nav.append(item);
  }
  return nav;
}

function cycleRequest(state, input = {}) {
  return {
    id: state.id,
    expectedVersion: state.version,
    expectedConfigVersion: state.config?.version ?? 0,
    ...input,
  };
}

function cycleMapping(state) {
  const existing = state.config?.mapping;
  const rows = el('div', 'd-grid gap-2 mt-3');
  const form = planningForm(
    'Save ledger mapping',
    (keyFor) =>
      api(
        'forecast.workbook.mapActuals',
        keyFor(
          cycleRequest(state, {
            mapping: {
              startMonth: start.value,
              months: Number(count.value),
              lines: Array.from(rows.children, (row) => row.readLine()),
            },
          }),
        ),
      ),
    () => {
      notify('Planning mapping saved.');
      location.hash = workbookPath + state.id + '/actuals';
    },
  );
  const grid = planningGrid();
  form.fields.append(grid);
  const start = planningInput(
    grid,
    'mapping-start',
    'First forecast month',
    existing?.startMonth ?? planningToday(),
    { type: 'month' },
  );
  const count = planningInput(
    grid,
    'mapping-count',
    'Forecast months',
    existing?.months ?? 12,
    { type: 'number', min: 1, max: 60 },
  );
  const sheetOptions = state.sheets
    .filter(({ id }) => id !== 'books-roll-forward')
    .map(({ id, name }) => [id, name]);
  const accountOptions = state.accounts.map(({ name, rootType }) => [
    name,
    name + ' (' + rootType + ')',
  ]);
  function addLine(line = {}) {
    if (rows.children.length >= 48) return;
    const block = el('div', 'border rounded p-3');
    const fields = planningGrid();
    const label = planningInput(
      fields,
      'mapping-label',
      'Planning line',
      line.label ?? '',
      { maxLength: 160 },
    );
    const section = cycleSelect(
      fields,
      'Statement',
      Object.entries(statementLabels),
      line.section ?? 'income',
    );
    const sheet = cycleSelect(
      fields,
      'Worksheet',
      sheetOptions,
      sheetOptions.find(
        ([id, name]) => id === line.sheet || name === line.sheet,
      )?.[0] ?? sheetOptions[0]?.[0],
    );
    const cell = planningInput(
      fields,
      'mapping-first',
      'First monthly cell',
      line.firstCell ?? '',
      { pattern: '[A-Za-z]{1,3}[1-9][0-9]{0,3}' },
    );
    const normal = cycleSelect(
      fields,
      'Positive actuals',
      [
        ['credit', 'Credits less debits'],
        ['debit', 'Debits less credits'],
      ],
      line.normal ?? 'credit',
    );
    const metric = cycleSelect(
      fields,
      'Board metric',
      [
        ['', 'None'],
        ['revenue', 'Revenue'],
        ['directCosts', 'Direct cost'],
        ['cash', 'Closing cash'],
      ],
      line.metric ?? '',
    );
    const opening = planningInput(
      fields,
      'mapping-opening',
      'Opening cash cell',
      line.openingCell ?? '',
      { required: false, pattern: '[A-Za-z]{1,3}[1-9][0-9]{0,3}' },
    );
    const accounts = cycleSelect(
      fields,
      'Posting accounts',
      accountOptions,
      line.accounts ?? [],
      true,
    );
    const key = line.key ?? 'line-' + crypto.randomUUID().slice(0, 24);
    block.readLine = () => ({
      key,
      label: label.value,
      section: section.value,
      sheet: sheet.value,
      firstCell: cell.value.toUpperCase(),
      normal: normal.value,
      basis: section.value === 'balance' ? 'closing' : 'movement',
      accounts: Array.from(accounts.selectedOptions, (option) => option.value),
      ...(metric.value ? { metric: metric.value } : {}),
      ...(opening.value ? { openingCell: opening.value.toUpperCase() } : {}),
    });
    block.append(
      fields,
      button('Remove line', () => block.remove()),
    );
    rows.append(block);
  }
  const actions = el('div', 'd-flex gap-2 flex-wrap mt-3');
  actions.append(button('Add planning line', () => addLine()));
  const flow = state.sheets.find(({ name }) => name === 'Forecast');
  if (flow)
    actions.append(
      button('Use Flow workbook rows', () => {
        if (
          existing &&
          !window.confirm(
            'Replace the mapping fields on this screen with the Flow workbook rows?',
          )
        )
          return;
        rows.replaceChildren();
        start.value = '2027-01';
        count.value = 36;
        for (const [key, label, firstCell, section, normal, metric, openingCell] of [
          ['revenue', 'Earned revenue', 'G60', 'income', 'credit', 'revenue'],
          ['delivery', 'Cost of service', 'G93', 'income', 'debit', 'directCosts'],
          ['opex', 'Operating expenses', 'G107', 'income', 'debit'],
          ['profit', 'Operating profit before tax', 'G108', 'income', 'credit'],
          ['deferred', 'Deferred revenue', 'G76', 'balance', 'credit'],
          [
            'cash',
            'Closing cash before financing',
            'G115',
            'balance',
            'debit',
            'cash',
            'G111',
          ],
          ['collections', 'Customer receipts', 'G112', 'cashflow', 'debit'],
          ['net-cash', 'Net cash flow before financing', 'G114', 'cashflow', 'debit'],
        ])
          addLine({
            key,
            label,
            firstCell,
            section,
            normal,
            metric,
            openingCell,
            sheet: flow.id,
          });
      }),
    );
  if (existing) existing.lines.forEach(addLine);
  else addLine();
  form.fields.append(actions, rows);
  if (!hasGroup('write')) {
    form.fields.disabled = true;
    form.form.querySelector('button[type=submit]').hidden = true;
  }
  return planningPanel('Workbook rows and Books posting accounts', form.form, true);
}

function cycleReference(ref, fallback) {
  return ref
    ? ref.name + ' · v' + ref.version + ' · effective ' + ref.effectiveMonth
    : fallback;
}

function varianceControls(state) {
  const actions = el('div', 'd-flex gap-2 flex-wrap mb-3');
  if (hasGroup('admin')) {
    for (const [kind, label] of [
      ['budget', 'Approve budget'],
      ['forecast', 'Approve as forecast'],
    ]) {
      if (kind === 'budget' && state.budget) continue;
      actions.append(
        button(label, async () => {
          if (
            !window.confirm(
              label + ' for ' + state.name + ' version ' + state.version + '?',
            )
          )
            return;
          await api('forecast.workbook.approve', {
            ...cycleRequest(state, { kind }),
            idempotencyKey: crypto.randomUUID(),
          });
          notify('Approved ' + kind + ' saved.');
          await route();
        }),
      );
    }
  }
  if (!hasGroup('write') || !state.closedThrough) return actions;
  const [first, ...months] = planningMonthList(state.config.mapping);
  const opening = new Date(Date.parse(first + '-01') - 1).toISOString().slice(0, 7);
  const candidates = [opening, first, ...months]
    .slice(0, -1)
    .filter(
      (month) =>
        month <= state.closedThrough &&
        (!state.rolledThrough || month > state.rolledThrough),
    );
  if (!candidates.length) return actions;
  const form = planningForm(
    'Create rolled draft',
    (keyFor) =>
      api(
        'forecast.workbook.rollForward',
        keyFor(
          cycleRequest(state, {
            through: through.value,
            name: name.value,
          }),
        ),
      ),
    (result) => {
      notify('Rolled forecast draft created.');
      location.hash = workbookPath + result.id;
    },
  );
  const through = cycleSelect(
    form.fields,
    'Closed through',
    candidates.map((month) => [month, month]),
    candidates.at(-1),
  );
  const name = planningInput(
    form.fields,
    'rolled-forecast-name',
    'Draft name',
    state.name.slice(0, 115) + ' · after ' + through.value,
    { maxLength: 160 },
  );
  through.addEventListener('change', () => {
    name.value = state.name.slice(0, 115) + ' · after ' + through.value;
  });
  const panel = planningPanel('Roll forecast forward', form.form);
  return elGroup(actions, panel);
}

function elGroup(...nodes) {
  const wrapper = el('div');
  wrapper.append(...nodes);
  return wrapper;
}

function detailCell(row, text, href) {
  const td = el('td');
  if (href) td.append(link(text, href));
  else td.textContent = text;
  row.append(td);
}

async function renderTransactionDetail(state, report, line, anchor) {
  const dialog = el('dialog', 'books-planning-dialog card');
  dialog.setAttribute('aria-labelledby', 'planning-transaction-heading');
  const title = el('h2', 'h3 mb-1', line.label + ' · ' + report.month);
  title.id = 'planning-transaction-heading';
  const body = el('div', 'card-body');
  const dataPane = el('div');
  const close = button('Close transactions', () => dialog.close());
  const show = async (offset = 0) => {
    const data = await api('forecast.workbook.transactions', {
      id: state.id,
      month: report.month,
      line: line.line,
      offset,
      configVersion: report.configVersion,
    });
    const table = makeTable([
      'Date',
      'Account',
      'Source',
      'Debit',
      'Credit',
      'Contribution',
    ]);
    for (const entry of data.transactions) {
      const tr = el('tr');
      detailCell(tr, entry.date.slice(0, 10));
      detailCell(tr, entry.account);
      const supported = postingReferences.has(entry.referenceType);
      detailCell(
        tr,
        entry.referenceName ?? '—',
        supported && entry.referenceName
          ? '#record/' +
              entry.referenceType +
              '/' +
              encodeURIComponent(entry.referenceName)
          : undefined,
      );
      tr.lastElementChild
        .querySelector('a')
        ?.addEventListener('click', () => dialog.close());
      detailCell(tr, cycleMoney(entry.debit));
      detailCell(tr, cycleMoney(entry.credit));
      detailCell(tr, cycleMoney(entry.amount));
      table.tbody.append(tr);
    }
    const pages = el('div', 'd-flex gap-2 mt-2');
    if (offset) pages.append(button('Previous', () => show(Math.max(0, offset - 50))));
    if (data.nextOffset !== null)
      pages.append(button('Next', () => show(data.nextOffset)));
    dataPane.replaceChildren(
      el(
        'p',
        'text-secondary',
        (data.basis === 'closing' ? 'Closing balance ' : 'Posted total ') +
          cycleMoney(data.total),
      ),
      data.transactions.length ? table.wrap : el('p', null, 'No posted transactions.'),
      pages,
    );
  };
  await show();
  if (!anchor.isConnected) return;
  body.append(title, dataPane, close);
  dialog.append(body);
  dialog.addEventListener(
    'close',
    () => {
      dialog.remove();
      if (anchor.isConnected) anchor.focus();
    },
    { once: true },
  );
  $('content').append(dialog);
  dialog.showModal();
  close.focus();
}

async function actualsPage(state, period, generation) {
  const content = $('content');
  if (!state.config) {
    content.append(
      empty(
        'Connect this workbook to Books',
        'Choose the monthly forecast rows and the posting accounts behind each actual.',
      ),
      link(
        'Set up ledger mapping',
        workbookPath + state.id + '/mapping',
        'btn btn-primary mt-3',
      ),
    );
    return;
  }
  const months = planningMonthList(state.config.mapping);
  const month = months.includes(period)
    ? period
    : (months.filter((m) => state.closedThrough && m <= state.closedThrough).at(-1) ??
      months[0]);
  const report = await api('forecast.workbook.variance', { id: state.id, month });
  if (generation !== routeGeneration) return;
  const filter = el('div', 'mb-3');
  const choose = cycleSelect(
    filter,
    'Month',
    months.map((value) => [value, value]),
    month,
  );
  choose.addEventListener('change', () => {
    location.hash = workbookPath + state.id + '/actuals/' + choose.value;
  });
  const table = makeTable([
    'Planning line',
    'Posted actual',
    'Approved budget',
    'vs budget',
    'Last forecast',
    'vs forecast',
    'Explanation',
  ]);
  for (const line of report.rows) {
    const row = el('tr');
    const linkValue = (value, delta) => {
      const td = el('td');
      if (line.actual !== null && value !== null) {
        const action = button(cycleMoney(value), () =>
          renderTransactionDetail(state, report, line, action),
        );
        action.className = 'btn btn-link p-0';
        action.setAttribute(
          'aria-label',
          (delta ? 'Variance for ' : 'Transactions for ') +
            line.label +
            ' ' +
            cycleMoney(value),
        );
        td.append(action);
      } else td.textContent = cycleMoney(value);
      if (delta)
        td.append(el('div', 'small text-secondary', cyclePercent(delta.percent)));
      return td;
    };
    row.append(
      el('th', null, line.label),
      linkValue(line.actual),
      el('td', null, cycleMoney(line.budget)),
      linkValue(line.vsBudget.amount, line.vsBudget),
      el('td', null, cycleMoney(line.forecast)),
      linkValue(line.vsForecast.amount, line.vsForecast),
    );
    const note = el('td');
    if (line.explanation)
      note.append(
        el('div', null, line.explanation.explanation),
        el('small', 'text-secondary', line.explanation.actor),
      );
    if (line.actual !== null && hasGroup('write')) {
      const form = planningForm(
        'Save explanation',
        (keyFor) =>
          api(
            'forecast.workbook.explain',
            keyFor(
              cycleRequest(state, {
                month: report.month,
                line: line.line,
                explanation: noteInput.value,
                expectedExplanationVersion: line.explanation?.version ?? 0,
              }),
            ),
          ),
        () => route(),
      );
      const field = el('label', 'd-block');
      const noteInput = el('textarea', 'form-control');
      noteInput.value = line.explanation?.explanation ?? '';
      noteInput.required = true;
      noteInput.maxLength = 2000;
      field.append(el('span', 'form-label', 'Explanation'), noteInput);
      form.fields.append(field);
      note.append(
        planningPanel(
          line.explanation ? 'Edit explanation' : 'Add explanation',
          form.form,
        ),
      );
    }
    row.append(note);
    table.tbody.append(row);
  }
  const context = el('div', 'text-secondary mb-3');
  context.append(
    el(
      'div',
      null,
      report.closed ? 'Closed month' : 'Open month. Posted actuals appear after close.',
    ),
    el(
      'div',
      null,
      'Approved budget · ' + cycleReference(report.budget, 'None for this month'),
    ),
    el(
      'div',
      null,
      'Last forecast · ' + cycleReference(report.forecast, 'None for this month'),
    ),
  );
  content.append(filter, context, table.wrap, varianceControls(state));
}

function driverPanel(state) {
  const form = planningForm(
    'Add operating driver tables',
    (keyFor) =>
      api(
        'forecast.workbook.addDrivers',
        keyFor({
          id: state.id,
          expectedVersion: state.version,
          startMonth: first.value,
          months: Number(months.value),
        }),
      ),
    () => {
      notify('Operating driver tables added.');
      location.hash = workbookPath + state.id;
    },
  );
  const first = planningInput(
    form.fields,
    'driver-start',
    'First model month',
    state.config?.mapping.startMonth ?? planningToday(),
    { type: 'month' },
  );
  const months = planningInput(
    form.fields,
    'driver-months',
    'Driver schedule months',
    state.config?.mapping.months ?? 12,
    { type: 'number', min: 1, max: 60 },
  );
  form.fields.prepend(
    el(
      'p',
      'text-secondary',
      'Add editable contract and hiring tables, schedules, and statements. Enter each contract or hire once in Operating Inputs.',
    ),
  );
  return planningPanel('Add reusable operating drivers', form.form);
}

async function downloadPlan(state, format) {
  const data = await api('forecast.workbook.export', {
    id: state.id,
    format,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  const bytes = Uint8Array.from(atob(data.contentBase64), (char) => char.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: data.mimeType }));
  const download = link('', url);
  download.download = data.filename;
  document.body.append(download);
  download.click();
  download.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function planMetrics(metrics) {
  const info = el('dl', 'row mb-3');
  for (const [label, value] of [
    ['Projected gross margin', cyclePercent(metrics.grossMargin)],
    ['Closing cash', cycleMoney(metrics.closingCash)],
    [
      'Cash low point',
      metrics.lowestCash
        ? cycleMoney(metrics.lowestCash.amount) + ' · ' + metrics.lowestCash.month
        : '—',
    ],
    [
      'Cash runway',
      metrics.firstNegativeCashMonth
        ? metrics.monthsBeforeNegativeCash +
          ' months · below zero in ' +
          metrics.firstNegativeCashMonth
        : metrics.lowestCash
          ? 'No shortfall in forecast'
          : '—',
    ],
  ]) {
    info.append(el('dt', 'col-sm-6', label), el('dd', 'col-sm-6', value));
  }
  return info;
}

async function reportsPage(state, interval, generation) {
  const content = $('content');
  const actions = el('div', 'd-flex flex-wrap align-items-end gap-2 mb-3');
  actions.append(button('Export Excel model', () => downloadPlan(state, 'xlsx')));
  content.append(actions);
  if (!state.config) {
    content.append(
      empty(
        'No statement lines mapped',
        'Map workbook rows or add operating driver tables to create the report.',
      ),
    );
    return;
  }
  actions.append(button('Export board PDF', () => downloadPlan(state, 'pdf')));
  const period = ['month', 'quarter', 'year'].includes(interval) ? interval : 'month';
  const result = await api('forecast.workbook.report', {
    id: state.id,
    interval: period,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  if (generation !== routeGeneration) return;
  const select = cycleSelect(
    actions,
    'Periods',
    [
      ['month', 'Months'],
      ['quarter', 'Quarters'],
      ['year', 'Years'],
    ],
    period,
  );
  select.addEventListener('change', () => {
    location.hash = workbookPath + state.id + '/reports/' + select.value;
  });
  const board = el('div', 'card-body');
  board.append(
    el(
      'p',
      'text-secondary',
      'Version ' +
        state.version +
        ' · ' +
        result.board.created +
        (result.board.through
          ? ' · actuals through ' + result.board.through
          : ' · forecast'),
    ),
    planMetrics(result.board.metrics),
  );
  if (result.board.variances.length) {
    const latest = el('ul', 'list-unstyled mb-0');
    for (const row of result.board.variances) {
      const item = el(
        'li',
        'mb-2',
        row.label +
          ' · ' +
          cycleMoney(row.difference) +
          ' vs ' +
          row.reference.toLowerCase(),
      );
      if (row.explanation) item.append(el('div', 'text-secondary', row.explanation));
      latest.append(item);
    }
    board.append(
      el('h3', 'h4', 'Largest variances · ' + result.board.variances[0].month),
      latest,
    );
  }
  content.append(planningPanel('Board summary', board, true));
  for (const [section, label] of Object.entries(statementLabels)) {
    const rows = result.rows.filter((row) => row.section === section);
    if (!rows.length) continue;
    const table = makeTable(['USD', ...result.periods]);
    for (const row of rows) {
      const tr = el('tr');
      const title = el('th', null, row.label);
      if (row.forecastOnly)
        title.append(el('div', 'text-secondary small', 'Forecast only'));
      tr.append(
        title,
        ...row.values.map((value) => el('td', 'text-nowrap', cycleMoney(value))),
      );
      table.tbody.append(tr);
    }
    if (section === 'income' && result.margin) {
      const tr = el('tr');
      tr.append(
        el('th', null, 'Gross margin'),
        ...result.margin.map((value) => el('td', null, cyclePercent(value))),
      );
      table.tbody.append(tr);
    }
    content.append(planningPanel(label, table.wrap, true));
  }
}

async function historyPage(state, offset, generation) {
  const history = await api('forecast.workbook.history', { id: state.id, offset });
  if (generation !== routeGeneration) return;
  const table = makeTable(['Version', 'Name', 'Saved by', 'Change', 'Saved', '']);
  for (const revision of history.versions) {
    const row = el('tr');
    for (const value of [
      revision.version,
      revision.name,
      revision.actor ?? '—',
      revision.reason,
      revision.created,
    ])
      row.append(el('td', null, value));
    if (revision.actorKind === 'agent')
      row.children[2].append(el('div', 'small text-secondary', 'AI / agent'));
    const actions = el('td');
    actions.append(
      link(
        'Review changes',
        workbookPath + state.id + '/review/' + revision.version,
        'btn btn-sm',
      ),
    );
    if (hasGroup('write') && revision.version !== state.version)
      actions.append(
        button('Restore as draft', async () => {
          if (
            !window.confirm(
              'Restore workbook version ' +
                revision.version +
                ' as a new draft version?',
            )
          )
            return;
          await api('forecast.workbook.restore', {
            id: state.id,
            expectedVersion: state.version,
            version: revision.version,
            idempotencyKey: crypto.randomUUID(),
          });
          notify('Restored workbook as a new version.');
          await route();
        }),
      );
    row.append(actions);
    table.tbody.append(row);
  }
  const pages = el('div', 'd-flex gap-2 mt-3');
  if (offset)
    pages.append(
      link(
        'Previous',
        workbookPath + state.id + '/history/' + Math.max(0, offset - 50),
        'btn',
      ),
    );
  if (history.nextOffset !== null)
    pages.append(
      link('Next', workbookPath + state.id + '/history/' + history.nextOffset, 'btn'),
    );
  $('content').append(table.wrap, pages);
}

async function workbookReviewPage(state, page, generation) {
  const [version, offset] = (page || '').split(':').map(Number);
  const diff = await api('forecast.workbook.review', {
    id: state.id,
    ...(version ? { version } : {}),
    offset: offset || 0,
  });
  if (generation !== routeGeneration) return;
  const content = $('content');
  content.append(
    el(
      'p',
      'text-secondary',
      diff.base.name +
        ' · v' +
        diff.base.version +
        ' → ' +
        diff.scenario.name +
        ' · v' +
        diff.scenario.version,
    ),
  );
  if (diff.impact) {
    const impact = el('div', 'row row-cols-1 row-cols-lg-2 mb-3');
    for (const [label, metrics] of [
      ['Before', diff.impact.base],
      ['After', diff.impact.scenario],
    ]) {
      const col = el('div', 'col');
      col.append(el('h2', 'h3', label), planMetrics(metrics));
      impact.append(col);
    }
    content.append(impact);
  } else if (diff.impactUnavailable) {
    content.append(el('p', 'text-secondary', diff.impactUnavailable));
  }
  const table = makeTable(['Worksheet', 'Cell', 'Before', 'After', 'Value change']);
  for (const change of diff.changes) {
    const row = el('tr');
    row.append(el('td', null, change.sheet), el('td', null, change.cell));
    for (const cell of [change.base, change.scenario]) {
      const td = el('td', null, cell.value ?? '—');
      if (cell.formula)
        td.append(el('div', 'text-secondary small text-break', cell.formula));
      row.append(td);
    }
    row.append(el('td', null, change.delta ?? '—'));
    table.tbody.append(row);
  }
  content.append(
    diff.changes.length
      ? table.wrap
      : el('p', 'text-secondary', 'No cell changes in this review.'),
  );
  const pages = el('div', 'd-flex gap-2 mt-3');
  const prefix =
    workbookPath + state.id + '/review/' + (version || state.version) + ':';
  if (offset) pages.append(link('Previous', prefix + Math.max(0, offset - 50), 'btn'));
  if (diff.nextOffset !== null)
    pages.append(link('Next', prefix + diff.nextOffset, 'btn'));
  content.append(pages);
  if (hasGroup('admin') && diff.scenario.version === state.version && state.config) {
    content.append(
      button('Approve reviewed version as forecast', async () => {
        if (!window.confirm('Approve the reviewed version as the official forecast?'))
          return;
        await api('forecast.workbook.approve', {
          ...cycleRequest(state, { kind: 'forecast' }),
          idempotencyKey: crypto.randomUUID(),
        });
        notify('Approved forecast saved.');
        location.hash = workbookPath + state.id + '/actuals';
      }),
    );
  }
}

async function workbookCycleView(id, view, page, generation) {
  const state = await api('forecast.workbook.planning', { id });
  if (generation !== routeGeneration) return;
  const titles = {
    actuals: 'Actuals vs plan',
    mapping: 'Ledger mapping',
    history: 'Version history',
    reports: 'Statements & board',
    review: 'Review spreadsheet changes',
  };
  const content = $('content');
  content.replaceChildren(cycleNav(id, view), heading(titles[view], state.name));
  if (view === 'mapping') {
    content.append(
      el(
        'p',
        'text-secondary',
        'Map consecutive monthly cells starting at the first forecast month. Select the Books accounts that represent each line. Leave accounts empty for a forecast-only row.',
      ),
      cycleMapping(state),
    );
    if (
      hasGroup('write') &&
      !state.sheets.some(({ id: key }) => key === 'books-operating-inputs')
    )
      content.append(driverPanel(state));
  }
  if (view === 'actuals') await actualsPage(state, page, generation);
  if (view === 'reports') await reportsPage(state, page, generation);
  if (view === 'history') await historyPage(state, Number(page) || 0, generation);
  if (view === 'review') await workbookReviewPage(state, page, generation);
}
