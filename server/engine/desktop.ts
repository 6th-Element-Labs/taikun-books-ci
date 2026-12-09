// Desktop dialogs are not part of the headless service. HTTP serves report exports.
const unavailable = () => {
  throw new Error('Desktop operation is unavailable in the accounting service');
};
export const getSavePath = unavailable;
export const showExportInFolder = unavailable;
export const showDialog = unavailable;
export const showToast = unavailable;
export const updatePrintTemplates = unavailable;
