import { parentPort, workerData } from 'node:worker_threads';
import { LocaleType, Univer, type IWorkbookData } from '@univerjs/core';
import { FUniver } from '@univerjs/core/facade';
import { UniverDocsPlugin } from '@univerjs/docs';
import { UniverFormulaEnginePlugin } from '@univerjs/engine-formula';
import { UniverRenderEnginePlugin } from '@univerjs/engine-render';
import { UniverSheetsPlugin } from '@univerjs/sheets';
import { UniverSheetsFormulaPlugin } from '@univerjs/sheets-formula';
import { UniverSheetsNumfmtPlugin } from '@univerjs/sheets-numfmt';
import '@univerjs/engine-formula/facade';
import '@univerjs/sheets/facade';
import '@univerjs/sheets-formula/facade';
import '@univerjs/sheets-numfmt/facade';

async function calculate(snapshot: IWorkbookData) {
  const univer = new Univer({
    locale: LocaleType.EN_US,
    locales: { [LocaleType.EN_US]: {} },
  });
  try {
    univer.registerPlugin(UniverRenderEnginePlugin);
    univer.registerPlugin(UniverFormulaEnginePlugin);
    univer.registerPlugin(UniverDocsPlugin);
    univer.registerPlugin(UniverSheetsPlugin);
    univer.registerPlugin(UniverSheetsFormulaPlugin);
    univer.registerPlugin(UniverSheetsNumfmtPlugin);
    const api = FUniver.newAPI(univer);
    const workbook = api.createWorkbook(snapshot);
    const formula = api.getFormula();
    const finished = formula.onCalculationResultApplied();
    formula.executeCalculation();
    await finished;
    return workbook.save();
  } finally {
    univer.dispose();
  }
}

void calculate(workerData).then(
  (snapshot) => parentPort!.postMessage({ snapshot }),
  () => parentPort!.postMessage({ failed: true }),
);
