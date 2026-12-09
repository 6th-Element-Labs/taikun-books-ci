'use strict';

const planningDollars = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
});
const planningMoney = (cents) => planningDollars.format(cents / 100);
const planningMetrics = [
  ['revenueCents', 'Revenue'],
  ['operatingProfitCents', 'Operating profit'],
  ['closingCashCents', 'Ending cash'],
  ['peakFundingNeedCents', 'Peak funding need'],
];

function planningPanel(label, body, open = false) {
  const details = el('details', 'card mb-3');
  details.open = open;
  details.append(el('summary', 'card-body py-3 fw-semibold', label), body);
  return details;
}

function planningInput(parent, name, label, value, attributes = {}) {
  const field = el('label', 'd-block');
  const input = el('input', 'form-control');
  Object.assign(input, { type: 'text', name, required: true, ...attributes });
  input.value = value;
  field.append(el('span', 'form-label', label), input);
  parent.append(field);
  return input;
}

function planningGrid() {
  return el('div', 'row row-cols-1 row-cols-md-2 row-cols-xl-3 g-3');
}

function planningForm(label, submit, onSaved) {
  const form = el('form', 'card-body');
  const fields = el('fieldset', 'border-0 p-0 m-0');
  const save = el('button', 'btn btn-primary mt-3', label);
  save.type = 'submit';
  const error = el('p', 'text-danger mt-3 mb-0');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  form.append(fields, save, error);
  let previousInput;
  let requestKey;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (save.disabled) return;
    const view = location.hash;
    error.hidden = true;
    fields.disabled = true;
    save.disabled = true;
    const keyFor = (input) => {
      const currentInput = JSON.stringify(input);
      if (currentInput !== previousInput) {
        previousInput = currentInput;
        requestKey = crypto.randomUUID();
      }
      return { ...input, idempotencyKey: requestKey };
    };
    try {
      const { result } = await submit(keyFor);
      if (form.isConnected && !$('app').hidden && location.hash === view)
        onSaved(result);
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
    } finally {
      fields.disabled = false;
      save.disabled = false;
    }
  });
  return { form, fields, save };
}

function planningAssumptions(scenario) {
  const saved = scenario?.drivers;
  const { form, fields, save } = planningForm(
    scenario ? 'Save assumptions' : 'Create plan',
    (keyFor) => {
      const drivers = {
        openingCashCents: Math.round(openingCash.valueAsNumber * 100),
        firstMonthRevenueCents: Math.round(revenue.valueAsNumber * 100),
        monthlyRevenueGrowthBps: Math.round(growth.valueAsNumber * 100),
        costOfRevenueBps: Math.round(cost.valueAsNumber * 100),
        collectionLagMonths: lag.valueAsNumber,
        monthlyOperatingExpensesCents: Math.round(opex.valueAsNumber * 100),
        personnel: [...personnel.children].map((row) => {
          const input = (field) => row.querySelector('input[name="' + field + '"]');
          return {
            role: input('role').value,
            startMonth: input('hireStartMonth').value,
            headcount: input('headcount').valueAsNumber,
            monthlyCostPerPersonCents: Math.round(
              input('monthlyCost').valueAsNumber * 100,
            ),
          };
        }),
      };
      const input = { name: name.value, drivers };
      if (scenario)
        return api(
          'forecast.scenario.update',
          keyFor({
            ...input,
            id: scenario.id,
            expectedVersion: scenario.version,
          }),
        );
      return api(
        'forecast.scenario.create',
        keyFor({
          ...input,
          startMonth: startMonth.value,
          months: months.valueAsNumber,
        }),
      );
    },
    (result) => {
      notify(scenario ? 'Assumptions saved.' : 'Plan created.');
      if (scenario) void route();
      else location.hash = '#planning/' + result.id;
    },
  );
  const now = new Date();
  const currentMonth =
    String(now.getFullYear()) + '-' + String(now.getMonth() + 1).padStart(2, '0');
  const month = {
    type: 'month',
    placeholder: 'YYYY-MM',
    min: '2000-01',
    max: '2099-12',
  };
  const money = { type: 'number', min: 0, max: 100000000, step: '0.01' };
  const number = { type: 'number', min: 0, step: 1 };
  const basics = planningGrid();
  const name = planningInput(basics, 'name', 'Scenario name', scenario?.name ?? '', {
    maxLength: 160,
  });
  const startMonth = planningInput(
    basics,
    'startMonth',
    'First month',
    scenario?.startMonth ?? currentMonth,
    month,
  );
  const months = planningInput(
    basics,
    'months',
    'Forecast months',
    scenario?.months ?? 36,
    { ...number, min: 1, max: 60 },
  );
  startMonth.readOnly = months.readOnly = Boolean(scenario);
  const operating = planningGrid();
  const openingCash = planningInput(
    operating,
    'openingCash',
    'Opening cash ($)',
    (saved?.openingCashCents ?? 0) / 100,
    { ...money, min: -money.max },
  );
  const revenue = planningInput(
    operating,
    'revenue',
    'First-month revenue ($)',
    (saved?.firstMonthRevenueCents ?? 0) / 100,
    money,
  );
  const growth = planningInput(
    operating,
    'growth',
    'Monthly revenue growth (%)',
    (saved?.monthlyRevenueGrowthBps ?? 0) / 100,
    { ...number, min: -100, max: 100, step: '0.01' },
  );
  const cost = planningInput(
    operating,
    'cost',
    'Direct cost as share of revenue (%)',
    (saved?.costOfRevenueBps ?? 0) / 100,
    { ...number, max: 1000, step: '0.01' },
  );
  const lag = planningInput(
    operating,
    'lag',
    'Collection delay (months)',
    saved?.collectionLagMonths ?? 0,
    { ...number, max: 12 },
  );
  const opex = planningInput(
    operating,
    'opex',
    'Monthly operating expenses excl. payroll ($)',
    (saved?.monthlyOperatingExpensesCents ?? 0) / 100,
    money,
  );
  const personnel = el('div');
  const addHire = el('button', 'btn btn-sm mt-2', 'Add personnel');
  addHire.type = 'button';
  const updateAddHire = () => {
    addHire.disabled = personnel.childElementCount >= 100;
  };
  function addPersonnel(hire = {}) {
    const row = el('div', 'border rounded p-3 mb-2');
    const grid = planningGrid();
    const role = planningInput(grid, 'role', 'Role', hire.role ?? '', {
      maxLength: 160,
    });
    planningInput(
      grid,
      'hireStartMonth',
      'Personnel start month',
      hire.startMonth ?? startMonth.value,
      month,
    );
    planningInput(grid, 'headcount', 'Headcount', hire.headcount ?? 1, {
      ...number,
      min: 1,
      max: 1000,
    });
    planningInput(
      grid,
      'monthlyCost',
      'Monthly cost per person ($)',
      (hire.monthlyCostPerPersonCents ?? 0) / 100,
      money,
    );
    const remove = el('button', 'btn btn-sm mt-3', 'Remove personnel row');
    remove.type = 'button';
    remove.addEventListener('click', () => {
      row.remove();
      updateAddHire();
      addHire.focus();
    });
    row.append(grid, remove);
    personnel.append(row);
    updateAddHire();
    return role;
  }
  addHire.addEventListener('click', () => addPersonnel().focus());
  for (const hire of saved?.personnel ?? []) addPersonnel(hire);
  fields.append(
    basics,
    el('h2', 'h3 mt-4', 'Revenue, expenses and cash'),
    operating,
    el('h2', 'h3 mt-4', 'Personnel'),
    personnel,
    addHire,
  );
  if (scenario && (!hasGroup('write') || scenario.status === 'frozen')) {
    fields.disabled = true;
    save.hidden = true;
  }
  return form;
}

function planningScenarioControls(scenario) {
  const copy = planningForm(
    'Copy scenario',
    (keyFor) =>
      api(
        'forecast.scenario.copy',
        keyFor({
          id: scenario.id,
          expectedVersion: scenario.version,
          name: name.value,
        }),
      ),
    (result) => {
      location.hash = '#planning/' + result.id;
    },
  );
  const name = planningInput(copy.fields, 'copyName', 'What-if name', '', {
    maxLength: 160,
  });
  const controls = [planningPanel('New what-if', copy.form)];
  if (hasGroup('admin') && scenario.status === 'draft') {
    const freeze = planningForm(
      'Freeze plan',
      (keyFor) =>
        api(
          'forecast.scenario.freeze',
          keyFor({
            id: scenario.id,
            expectedVersion: scenario.version,
          }),
        ),
      () => {
        notify('Plan frozen.');
        void route();
      },
    );
    freeze.fields.append(
      el(
        'p',
        'm-0',
        'Save this version and its forecast as a fixed baseline. You can copy it to explore changes.',
      ),
    );
    controls.push(planningPanel('Freeze as baseline', freeze.form));
  }
  return controls;
}

function planningForecast(result) {
  const metrics = el('div', 'row row-cols-2 row-cols-xl-4 g-3 mb-3');
  for (const [key, label] of planningMetrics) {
    const column = el('div', 'col');
    const card = el('div', 'card h-100');
    const body = el('div', 'card-body');
    body.append(
      el('div', 'text-secondary', label),
      el('div', 'h2 mb-0', planningMoney(result.summary[key])),
    );
    card.append(body);
    column.append(card);
    metrics.append(column);
  }
  const columns = [
    ['month', 'Month'],
    ['revenueCents', 'Revenue'],
    ['directCostCents', 'Direct costs'],
    ['grossProfitCents', 'Gross profit'],
    ['headcount', 'Headcount'],
    ['payrollCents', 'Payroll'],
    ['operatingExpensesCents', 'Other expenses'],
    ['operatingProfitCents', 'Operating profit'],
    ['receiptsCents', 'Receipts'],
    ['netCashCents', 'Net cash change'],
    ['closingCashCents', 'Closing cash'],
  ];
  const { wrap, tbody } = makeTable(columns.map(([, label]) => label));
  for (const month of result.rows) {
    const row = el('tr');
    for (const [field] of columns)
      row.append(
        el(
          'td',
          'text-nowrap',
          field.endsWith('Cents') ? planningMoney(month[field]) : month[field],
        ),
      );
    tbody.append(row);
  }
  return [
    metrics,
    el('h2', 'h3 mt-4', 'Monthly forecast'),
    el(
      'p',
      'text-secondary',
      'Cash starts at the amount entered. Collections come from forecast revenue after the selected delay. Costs are paid in the month incurred.',
    ),
    wrap,
  ];
}

async function planningView(id, arg, generation) {
  const content = $('content');
  if (id === 'new' && hasGroup('write')) {
    content.replaceChildren(
      link('Back to planning', '#planning', 'd-inline-block mb-3'),
      heading('New plan'),
      planningPanel('Assumptions', planningAssumptions(), true),
    );
    return;
  }
  if (id === 'compare') {
    const scenario = await api('forecast.scenario.get', { id: arg });
    if (!scenario.baseId)
      throw new Error('Copy this plan to create a scenario to compare.');
    const result = await api('forecast.compare', {
      baseId: scenario.baseId,
      scenarioId: arg,
    });
    if (generation !== routeGeneration) return;
    const { wrap, tbody } = makeTable([
      'Metric',
      result.baseline.scenario.name,
      result.scenario.scenario.name,
      'Change',
    ]);
    for (const [key, label] of planningMetrics) {
      const row = el('tr');
      const metric = el('th', null, label);
      metric.scope = 'row';
      row.append(
        metric,
        el('td', null, planningMoney(result.baseline.summary[key])),
        el('td', null, planningMoney(result.scenario.summary[key])),
        el('td', null, planningMoney(result.delta[key])),
      );
      tbody.append(row);
    }
    const monthly = makeTable([
      'Month',
      'Baseline profit',
      'Scenario profit',
      'Baseline cash',
      'Scenario cash',
      'Cash change',
    ]);
    result.baseline.rows.forEach((base, index) => {
      const alternative = result.scenario.rows[index];
      const row = el('tr');
      const month = el('th', null, base.month);
      month.scope = 'row';
      row.append(month);
      for (const value of [
        base.operatingProfitCents,
        alternative.operatingProfitCents,
        base.closingCashCents,
        alternative.closingCashCents,
        result.monthlyDelta[index].closingCashCents,
      ])
        row.append(el('td', 'text-nowrap', planningMoney(value)));
      monthly.tbody.append(row);
    });
    const baseline = result.baseline.scenario;
    const copyVersion = result.scenario.scenario.baseVersion;
    const versionNote =
      baseline.version === copyVersion
        ? 'Baseline version ' + baseline.version
        : 'Copied from baseline version ' +
          copyVersion +
          '. Comparing with current version ' +
          baseline.version +
          '.';
    content.replaceChildren(
      link('Back to scenario', '#planning/' + arg, 'd-inline-block mb-3'),
      heading('Compare scenarios', versionNote),
      wrap,
      el('h2', 'h3 mt-4', 'Monthly comparison'),
      monthly.wrap,
    );
    return;
  }
  if (!id || id === 'page' || id === 'spreadsheets') {
    const limit = 50;
    const offset = id === 'page' ? Number(arg) : 0;
    const workbookOffset = id === 'spreadsheets' ? Number(arg) : 0;
    const [collection, { scenarios, nextOffset }] = await Promise.all([
      api('forecast.workbook.list', { limit, offset: workbookOffset }),
      api('forecast.scenario.list', { limit, offset }),
    ]);
    if (generation !== routeGeneration) return;
    const header = heading(
      'Planning',
      'Build monthly operating plans and compare what-if scenarios.',
    );
    if (hasGroup('write'))
      header.append(link('New plan', '#planning/new', 'btn btn-primary'));
    content.replaceChildren(header, workbookCatalog(collection, workbookOffset));
    if (scenarios.length) {
      content.append(el('h2', 'h3', 'Monthly operating plans'));
      const { wrap, tbody } = makeTable([
        'Scenario',
        'First month',
        'Months',
        'Status',
      ]);
      for (const scenario of scenarios) {
        const row = el('tr');
        const title = el('td');
        title.append(link(scenario.name, '#planning/' + scenario.id));
        row.append(
          title,
          el('td', null, scenario.startMonth),
          el('td', null, scenario.months),
          el('td', null, scenario.status === 'frozen' ? 'Frozen' : 'Draft'),
        );
        tbody.append(row);
      }
      content.append(wrap);
    } else {
      content.append(
        empty(
          'No plans yet',
          'Saved forecasts and what-if scenarios will appear here.',
        ),
      );
    }
    const pages = el('div', 'd-flex gap-2 mt-3');
    if (offset > 0)
      pages.append(
        link('Previous', '#planning/page/' + Math.max(0, offset - limit), 'btn btn-sm'),
      );
    if (nextOffset !== null)
      pages.append(link('Next', '#planning/page/' + nextOffset, 'btn btn-sm'));
    if (pages.childElementCount) content.append(pages);
    return;
  }
  const result = await api('forecast.run', { id });
  if (generation !== routeGeneration) return;
  const { scenario } = result;
  const header = heading(
    scenario.name,
    'Monthly operating plan · ' +
      (scenario.status === 'frozen' ? 'Frozen baseline' : 'Draft'),
  );
  if (scenario.baseId)
    header.append(
      link('Compare with baseline', '#planning/compare/' + id, 'btn btn-primary'),
    );
  content.replaceChildren(
    link('Back to planning', '#planning', 'd-inline-block mb-3'),
    header,
    planningPanel('Assumptions', planningAssumptions(scenario)),
    ...(hasGroup('write') ? planningScenarioControls(scenario) : []),
    ...planningForecast(result),
  );
}
