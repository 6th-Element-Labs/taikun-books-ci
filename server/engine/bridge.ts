import { DatabaseManager } from 'backend/database/manager';
import { Fyo } from 'fyo';
import { AuthDemuxBase } from 'utils/auth/types';
import setupInstance from 'src/setup/setupInstance';
import { initializeInstance } from 'src/utils/initialization';
import { models } from 'models/index';
import { GeneralLedger } from 'reports/GeneralLedger/GeneralLedger';
import { TrialBalance } from 'reports/TrialBalance/TrialBalance';
import { ProfitAndLoss } from 'reports/ProfitAndLoss/ProfitAndLoss';
import { BalanceSheet } from 'reports/BalanceSheet/BalanceSheet';
export { DatabaseManager, Fyo, setupInstance, initializeInstance, models };
export const reportModels = {
  GeneralLedger,
  TrialBalance,
  ProfitAndLoss,
  BalanceSheet,
};
export class ServerAuth extends AuthDemuxBase {
  async getCreds() {
    return { errorLogUrl: '', tokenString: '', telemetryUrl: '' };
  }
}
export async function openEngine(dbPath: string) {
  let dm: DatabaseManager;
  class ServerDatabase extends DatabaseManager {
    constructor() {
      super();
      dm = this;
    }
  }
  const fyo = new Fyo({
    DatabaseDemux: ServerDatabase,
    AuthDemux: ServerAuth,
    isElectron: false,
  });
  fyo.store.appVersion = '0.37.0';
  fyo.store.skipTelemetryLogging = true;
  fyo.auth.user = 'system:bootstrap';
  try {
    await fyo.db.connectToDatabase(dbPath, 'us');
    await initializeInstance(dbPath, false, 'us', fyo);
    return { fyo, dm: dm! };
  } catch (error) {
    await fyo.close().catch(() => {});
    throw error;
  }
}
export { createEngine } from './service';
