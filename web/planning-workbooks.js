'use strict';

const workbookPath = '#planning/workbook/';
const uploadLimit = 4500000;
let activeWorkbookView;
let workbookEditorModule;

function closeWorkbookView() {
  const current = activeWorkbookView;
  if (!current) return true;
  if (current.dirty() && !window.confirm('Discard your unsaved spreadsheet edits?')) {
    history.replaceState(null, '', current.hash);
    return false;
  }
  current.close();
  activeWorkbookView = undefined;
  return true;
}

function workbookEditor() {
  if (!workbookEditorModule) {
    const styles = el('link');
    styles.rel = 'stylesheet';
    styles.href = '/static/planning-sheet/editor.css';
    document.head.append(styles);
    workbookEditorModule = import('/static/planning-sheet/editor.js').catch((error) => {
      styles.remove();
      workbookEditorModule = undefined;
      throw error;
    });
  }
  return workbookEditorModule;
}

function workbookCatalog(collection, offset = 0) {
  const pane = el('section', 'mb-4');
  const top = el(
    'div',
    'd-flex justify-content-between align-items-center flex-wrap gap-2 mb-2',
  );
  top.append(el('h2', 'h3 mb-0', 'Spreadsheets'));
  pane.append(top);
  if (hasGroup('write')) {
    const actions = el('div', 'd-flex gap-2 flex-wrap');
    const newBook = planningForm(
      'Create spreadsheet',
      (keyFor) => api('forecast.workbook.create', keyFor({ name: name.value })),
      (result) => {
        location.hash = workbookPath + result.id;
      },
    );
    const name = planningInput(
      newBook.fields,
      'workbook-name',
      'Spreadsheet name',
      '',
      { maxLength: 160 },
    );
    const newPanel = planningPanel('New spreadsheet', newBook.form);
    newPanel.hidden = true;
    const create = button(
      'New spreadsheet',
      () => {
        newPanel.hidden = !newPanel.hidden;
        newPanel.open = !newPanel.hidden;
        if (newPanel.open) name.focus();
      },
      true,
    );
    const upload = el('input', 'visually-hidden');
    upload.type = 'file';
    upload.id = 'planning-workbook-files';
    upload.accept = '.xlsx';
    upload.multiple = true;
    upload.setAttribute('aria-label', 'Upload spreadsheets');
    const uploadButton = button('Upload spreadsheets', () => upload.click());
    const uploadStatus = el('div', 'mb-2');
    uploadStatus.setAttribute('role', 'status');
    uploadStatus.hidden = true;
    upload.addEventListener('change', async () => {
      const files = [...upload.files];
      if (!files.length) return;
      const origin = location.hash;
      upload.disabled = uploadButton.disabled = true;
      uploadStatus.hidden = false;
      const added = [];
      const failures = [];
      try {
        for (const file of files) {
          uploadStatus.textContent = 'Importing ' + file.name + '…';
          try {
            if (!/\.xlsx$/i.test(file.name) || file.size > uploadLimit)
              throw new Error('Choose an .xlsx file up to 4.5 MB.');
            const { result } = await api('forecast.workbook.import', {
              filename: file.name,
              contentBase64: await fileToBase64(file),
              idempotencyKey: crypto.randomUUID(),
            });
            added.push(result);
          } catch (error) {
            failures.push(file.name + ' — ' + error.message);
          }
        }
        if (location.hash !== origin || !pane.isConnected) return;
        if (added.length === 1 && !failures.length) {
          location.hash = workbookPath + added[0].id;
        } else {
          if (added.length) {
            const updated = {
              ...collection,
              workbooks: [...added, ...collection.workbooks],
            };
            const refreshed = workbookCatalog(updated, offset);
            pane.replaceWith(refreshed);
            refreshed.prepend(outcome());
          } else {
            uploadStatus.replaceChildren(outcome());
          }
        }
      } finally {
        upload.value = '';
        upload.disabled = uploadButton.disabled = false;
      }
      function outcome() {
        const note = el(
          'div',
          failures.length ? 'alert alert-warning' : 'alert alert-success',
        );
        note.setAttribute('role', 'status');
        if (added.length)
          note.append(el('p', 'mb-0', 'Imported ' + added.length + ' spreadsheets.'));
        for (const failure of failures) note.append(el('p', 'mb-0', failure));
        return note;
      }
    });
    actions.append(create, uploadButton, upload);
    top.append(actions);
    pane.append(uploadStatus, newPanel);
  }
  if (collection.workbooks.length) {
    const { wrap, tbody } = makeTable(['Spreadsheet', 'Source', 'Version']);
    for (const workbook of collection.workbooks) {
      const title = el('td');
      title.append(link(workbook.name, workbookPath + workbook.id));
      const row = el('tr');
      row.append(
        title,
        el(
          'td',
          null,
          workbook.baseId
            ? 'What-if copy'
            : workbook.sourceFilename || 'Created in Books',
        ),
        el('td', null, workbook.version),
      );
      tbody.append(row);
    }
    pane.append(wrap);
  } else {
    pane.append(
      el(
        'p',
        'text-secondary mb-0',
        'Create a spreadsheet or upload Excel workbooks to start.',
      ),
    );
  }
  const pages = el('div', 'd-flex gap-2 mt-2');
  if (offset > 0)
    pages.append(
      link(
        'Previous spreadsheets',
        '#planning/spreadsheets/' + Math.max(0, offset - 50),
        'btn btn-sm',
      ),
    );
  if (collection.nextOffset !== null)
    pages.append(
      link(
        'More spreadsheets',
        '#planning/spreadsheets/' + collection.nextOffset,
        'btn btn-sm',
      ),
    );
  if (pages.childElementCount) pane.append(pages);
  return pane;
}

function workbookSignature(snapshot) {
  return JSON.stringify(snapshot, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || !value.f)
      return value;
    const { v, t, ...formula } = value;
    return formula;
  });
}

async function openPlanningWorkbook(id, generation) {
  const [doc, library] = await Promise.all([
    api('forecast.workbook.get', { id }),
    workbookEditor(),
  ]);
  if (generation !== routeGeneration) return;
  const writable = hasGroup('write');
  const host = el('div', 'books-workbook-editor border rounded mb-3');
  const controls = el('div', 'd-flex align-items-center flex-wrap gap-2 mb-3');
  const versionLabel = el('span', 'text-secondary ms-1');
  versionLabel.setAttribute('role', 'status');
  const updateWarning = el('div', 'alert alert-warning mb-3');
  updateWarning.hidden = true;
  const syncMessage = el(
    'span',
    null,
    'A newer version is available. Your edits are still open.',
  );
  const refresh = button('Load latest version', async () => {
    if (
      dirty() &&
      !window.confirm(
        'Discard your unsaved spreadsheet edits and load the latest version?',
      )
    )
      return;
    const latest = await api('forecast.workbook.get', { id });
    if (activeWorkbookView === view) mount(latest);
  });
  updateWarning.append(syncMessage, refresh);
  const headingBox = heading(doc.name);
  const content = $('content');
  content.replaceChildren(
    link('All spreadsheets', '#planning', 'd-inline-block mb-2'),
    headingBox,
    controls,
    updateWarning,
    host,
  );
  let editor;
  let checkpoint;
  let version = doc.version;
  let pending = false;
  let saving = false;
  let animation;
  let lastRequest;
  let key;
  const hash = location.hash;
  function dirty() {
    return Boolean(
      writable &&
      editor &&
      (editor.isEditing() || workbookSignature(editor.snapshot()) !== checkpoint),
    );
  }
  function updateStatus() {
    if (!editor || activeWorkbookView !== view) return;
    versionLabel.textContent =
      'Version ' +
      version +
      (writable ? (dirty() ? ' · Unsaved changes' : ' · Saved') : ' · Read only');
  }
  function changed() {
    if (!animation)
      animation = requestAnimationFrame(() => {
        animation = undefined;
        updateStatus();
      });
  }
  function mount(latest) {
    const selected = editor?.activeSheet();
    editor?.close();
    host.replaceChildren();
    editor = library.openWorkbook(host, latest.snapshot, writable, selected, changed);
    checkpoint = workbookSignature(editor.snapshot());
    version = latest.version;
    headingBox.querySelector('h1').textContent = latest.name;
    updateWarning.hidden = true;
    updateStatus();
  }
  const unload = (event) => {
    if (!dirty()) return;
    event.preventDefault();
    event.returnValue = '';
  };
  const view = {
    hash,
    dirty,
    close() {
      clearInterval(timer);
      if (animation) cancelAnimationFrame(animation);
      window.removeEventListener('beforeunload', unload);
      editor?.close();
      editor = undefined;
    },
  };
  const timer = setInterval(async () => {
    if (pending || saving || !editor || activeWorkbookView !== view || document.hidden)
      return;
    pending = true;
    try {
      const latest = await api('forecast.workbook.get', { id, knownVersion: version });
      if (
        activeWorkbookView !== view ||
        saving ||
        latest.version <= version ||
        !latest.snapshot
      )
        return;
      if (dirty()) updateWarning.hidden = false;
      else mount(latest);
    } catch {
      // A later poll or an explicit save will retry the request.
    } finally {
      pending = false;
    }
  }, 3000);
  activeWorkbookView = view;
  window.addEventListener('beforeunload', unload);
  if (writable) {
    controls.append(
      button(
        'Save spreadsheet',
        async () => {
          if (editor.isEditing())
            throw new Error('Finish editing the active cell before saving.');
          const snapshot = editor.snapshot();
          const snapshotJson = JSON.stringify(snapshot);
          const identity = JSON.stringify([version, snapshotJson]);
          if (identity !== lastRequest) key = crypto.randomUUID();
          lastRequest = identity;
          saving = true;
          try {
            const { result } = await api('forecast.workbook.save', {
              id,
              expectedVersion: version,
              snapshotJson,
              idempotencyKey: key,
            });
            if (activeWorkbookView !== view) return;
            version = result.version;
            checkpoint = workbookSignature(snapshot);
            headingBox.querySelector('h1').textContent = result.name;
            updateWarning.hidden = true;
            updateStatus();
            notify('Spreadsheet saved.');
          } catch (error) {
            if (error.code === 'version_conflict') updateWarning.hidden = false;
            throw error;
          } finally {
            saving = false;
          }
        },
        true,
      ),
    );
    const copy = planningForm(
      'Copy spreadsheet',
      (keyFor) => {
        if (dirty())
          throw new Error('Save your spreadsheet before creating a what-if copy.');
        return api(
          'forecast.workbook.copy',
          keyFor({ id, expectedVersion: version, name: copyName.value }),
        );
      },
      (result) => {
        location.hash = workbookPath + result.id;
      },
    );
    const copyName = planningInput(
      copy.fields,
      'copy-workbook-name',
      'What-if name',
      doc.name.slice(0, 148) + ' what-if',
      { maxLength: 160 },
    );
    const copyPanel = planningPanel('Copy as what-if', copy.form);
    copyPanel.hidden = true;
    controls.append(
      button('Copy as what-if', () => {
        copyPanel.hidden = !copyPanel.hidden;
        copyPanel.open = !copyPanel.hidden;
        if (copyPanel.open) copyName.select();
      }),
    );
    content.insertBefore(copyPanel, host);
  }
  if (doc.baseId)
    controls.append(
      link('Review what-if', workbookPath + id + '/review', 'btn'),
    );
  controls.append(
    link('Actuals vs plan', workbookPath + id + '/actuals', 'btn'),
    link('Version history', workbookPath + id + '/history', 'btn'),
    link('Statements & board', workbookPath + id + '/reports', 'btn'),
  );
  controls.append(versionLabel);
  try {
    mount(doc);
  } catch (error) {
    view.close();
    activeWorkbookView = undefined;
    throw error;
  }
}

async function comparePlanningWorkbooks(id, offset, generation) {
  const copy = await api('forecast.workbook.get', { id, knownVersion: 1 });
  if (!copy.baseId)
    throw new Error('Create a what-if copy to compare two spreadsheets.');
  const result = await api('forecast.workbook.compare', {
    baseId: copy.baseId,
    scenarioId: id,
    limit: 100,
    offset,
  });
  if (generation !== routeGeneration) return;
  const content = $('content');
  content.replaceChildren(
    link('Back to spreadsheet', workbookPath + id, 'd-inline-block mb-3'),
    heading(
      'Compare spreadsheets',
      'Baseline version ' +
        result.base.version +
        ' · What-if version ' +
        result.scenario.version +
        (result.base.version !== copy.baseVersion
          ? ' · Copied from baseline version ' + copy.baseVersion
          : ''),
    ),
  );
  if (!result.changes.length) {
    content.append(
      el('p', 'text-secondary', 'The saved spreadsheets have no cell changes.'),
    );
    return;
  }
  const { wrap, tbody } = makeTable([
    'Worksheet',
    'Cell',
    result.base.name,
    result.scenario.name,
    'Change',
  ]);
  function comparedCell(cell) {
    const td = el('td', null, cell.value ?? '—');
    if (cell.formula)
      td.append(el('div', 'small text-secondary text-break', cell.formula));
    return td;
  }
  for (const change of result.changes) {
    const row = el('tr');
    row.append(
      el('td', null, change.sheet),
      el('td', null, change.cell),
      comparedCell(change.base),
      comparedCell(change.scenario),
      el('td', null, change.delta ?? '—'),
    );
    tbody.append(row);
  }
  content.append(wrap);
  const pages = el('div', 'd-flex gap-2 mt-3');
  if (offset > 0)
    pages.append(
      link(
        'Previous changes',
        workbookPath + id + '/compare/' + Math.max(0, offset - 100),
        'btn btn-sm',
      ),
    );
  if (result.nextOffset !== null)
    pages.append(
      link(
        'More changes',
        workbookPath + id + '/compare/' + result.nextOffset,
        'btn btn-sm',
      ),
    );
  if (pages.childElementCount) content.append(pages);
}
