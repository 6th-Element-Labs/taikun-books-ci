import { t } from 'fyo';
import { COATree } from 'models/baseModels/Account/types';

/** Same tree as fixtures/verified/us.json. Fallback must not restore Debtors/Creditors. */
export function getStandardCOA(): COATree {
  return {
    [t`Assets`]: {
      [t`Current Assets`]: {
        [t`Petty Cash`]: {
          accountType: 'Cash',
        },
        [t`Bank Accounts`]: {
          accountType: 'Bank',
          isGroup: true,
        },
        [t`Accounts Receivable`]: {
          accountType: 'Receivable',
        },
        [t`Prepaid Expenses`]: {},
        [t`Inventory`]: {
          [t`Inventory Asset`]: {
            accountType: 'Stock',
          },
          accountType: 'Stock',
        },
        [t`Other Current Assets`]: {
          isGroup: true,
        },
        [t`Temporary Opening`]: {
          accountType: 'Temporary',
        },
      },
      [t`Fixed Assets`]: {
        [t`Computers and Equipment`]: {
          accountType: 'Fixed Asset',
        },
        [t`Furniture and Fixtures`]: {
          accountType: 'Fixed Asset',
        },
        [t`Accumulated Depreciation`]: {
          accountType: 'Accumulated Depreciation',
        },
      },
      rootType: 'Asset',
    },
    [t`Liabilities`]: {
      [t`Current Liabilities`]: {
        [t`Accounts Payable`]: {
          accountType: 'Payable',
        },
        [t`Credit Cards`]: {
          isGroup: true,
        },
        [t`Sales Tax Payable`]: {
          accountType: 'Tax',
        },
        [t`Payroll Liabilities`]: {},
        [t`Accrued Expenses`]: {},
        [t`Stock Received But Not Billed`]: {
          accountType: 'Stock Received But Not Billed',
        },
      },
      [t`Long-term Liabilities`]: {
        [t`Notes Payable`]: {},
      },
      rootType: 'Liability',
    },
    [t`Equity`]: {
      [t`Capital Stock`]: {
        accountType: 'Equity',
      },
      [t`Owner Draws`]: {
        accountType: 'Equity',
      },
      [t`Owner Contributions`]: {
        accountType: 'Equity',
      },
      [t`Dividends Paid`]: {
        accountType: 'Equity',
      },
      [t`Opening Balance Equity`]: {
        accountType: 'Equity',
      },
      [t`Retained Earnings`]: {
        accountType: 'Equity',
      },
      rootType: 'Equity',
    },
    [t`Income`]: {
      [t`Service Revenue`]: {},
      [t`Product Sales`]: {},
      [t`Other Income`]: {
        [t`Interest Income`]: {},
        [t`Discounts`]: {
          accountType: 'Income Account',
        },
      },
      rootType: 'Income',
    },
    [t`Expenses`]: {
      [t`Cost of Sales`]: {
        [t`Cost of Goods Sold`]: {
          accountType: 'Cost of Goods Sold',
        },
        [t`Stock Adjustment`]: {
          accountType: 'Stock Adjustment',
        },
        [t`Expenses Included In Valuation`]: {
          accountType: 'Expenses Included In Valuation',
        },
      },
      [t`Operating Expenses`]: {
        [t`Bank Fees`]: {},
        [t`Cloud and Software`]: {},
        [t`Contractors`]: {},
        [t`Depreciation`]: {
          accountType: 'Depreciation',
        },
        [t`Insurance`]: {},
        [t`Legal and Professional`]: {},
        [t`Meals and Entertainment`]: {},
        [t`Office Expenses`]: {},
        [t`Rent`]: {},
        [t`Travel`]: {},
        [t`Utilities`]: {},
        [t`Payroll Expense`]: {},
        [t`Write Off`]: {},
        [t`Round Off`]: {
          accountType: 'Round Off',
        },
        [t`Exchange Gain/Loss`]: {},
      },
      rootType: 'Expense',
    },
  };
}
