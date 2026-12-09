import {
  createUniver,
  LocaleType,
  mergeLocales,
  type IWorkbookData,
} from '@univerjs/presets';
import { CommandType } from '@univerjs/core';
import { UniverSheetsCorePreset } from '@univerjs/preset-sheets-core';
import English from '@univerjs/preset-sheets-core/locales/en-US';
import '@univerjs/preset-sheets-core/lib/index.css';

export function openWorkbook(
  container: HTMLElement,
  snapshot: IWorkbookData,
  editable: boolean,
  selectedSheet: string | undefined,
  changed: () => void,
) {
  const { univer, univerAPI } = createUniver({
    locale: LocaleType.EN_US,
    locales: { [LocaleType.EN_US]: mergeLocales(English) },
    darkMode: document.documentElement.dataset.bsTheme === 'dark',
    presets: [UniverSheetsCorePreset({ container, disableAutoFocus: true })],
  });
  try {
    const workbook = univerAPI.createWorkbook(snapshot);
    if (!editable) workbook.setEditable(false);
    if (selectedSheet && workbook.getSheetBySheetId(selectedSheet))
      workbook.setActiveSheet(selectedSheet);
    let editing = false;
    const events = [
      univerAPI.addEvent(univerAPI.Event.SheetEditStarted, () => {
        editing = true;
      }),
      univerAPI.addEvent(univerAPI.Event.SheetEditEnded, () => {
        editing = false;
        changed();
      }),
      univerAPI.addEvent(univerAPI.Event.CommandExecuted, (event) => {
        if (event.type === CommandType.MUTATION) changed();
      }),
    ];
    const observer = new MutationObserver(() =>
      univerAPI.toggleDarkMode(document.documentElement.dataset.bsTheme === 'dark'),
    );
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-bs-theme'],
    });
    return {
      snapshot: () => workbook.save(),
      activeSheet: () => workbook.getActiveSheet().getSheetId(),
      isEditing: () => editing,
      close() {
        observer.disconnect();
        for (const event of events) event.dispose();
        univer.dispose();
      },
    };
  } catch (error) {
    univer.dispose();
    throw error;
  }
}
