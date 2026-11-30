/**
 * Machine status tracker for the "[RBD] Asset Maintenance" Google Sheet.
 * Installed in the sheet via Extensions > Apps Script (this file is a copy for reference).
 *
 * When someone changes a machine's status on the Asset List tab:
 *  - Down or Maintenance: "Status since" gets the date and time, the old "Expected back" and "Reason"
 *    are cleared, and a row is opened in the Repair log (Discovery Date, Item ID, Item name, Issue).
 *  - Back to Operational: "Last performed date" gets today's date, "Status since", "Expected back"
 *    and "Reason" are cleared, and the open Repair log row gets its Resolved Date and Downtime (days).
 * Typing a "Reason" copies it into the open Repair log row's Issue.
 *
 * The Machine Map (rbd-weld.vercel.app/machine-map) reads these columns from the Asset List.
 * Columns are found by their heading in row 2, so they can be moved.
 */

const ASSET_SHEET = 'Asset List';
const LOG_SHEET = 'Repair log';
const HEADER_ROW = 2;
const FIRST_DATA_ROW = 3;

function onEdit(e) {
  if (!e || !e.range) return;
  const sheet = e.range.getSheet();
  if (sheet.getName() !== ASSET_SHEET || e.range.getLastRow() < FIRST_DATA_ROW) return;

  const col = assetColumns_(sheet);
  if (!col.status) return;
  const firstCol = e.range.getColumn();
  const lastCol = e.range.getLastColumn();
  const firstRow = Math.max(e.range.getRow(), FIRST_DATA_ROW);
  const single = e.range.getNumRows() === 1 && e.range.getNumColumns() === 1;

  for (let row = firstRow; row <= e.range.getLastRow(); row++) {
    if (col.status >= firstCol && col.status <= lastCol) {
      const oldStatus = single ? kind_(e.oldValue) : null;
      statusChanged_(sheet, col, row, oldStatus, kind_(sheet.getRange(row, col.status).getValue()));
    } else if (col.reason && col.reason >= firstCol && col.reason <= lastCol) {
      reasonChanged_(sheet, col, row);
    }
  }
}

// 'down', 'maintenance', 'operational' or '' from whatever is in the cell
function kind_(value) {
  const v = String(value || '').toLowerCase();
  if (v.indexOf('down') !== -1) return 'down';
  if (v.indexOf('maintenance') !== -1) return 'maintenance';
  if (v.indexOf('operational') !== -1) return 'operational';
  return '';
}

function statusChanged_(sheet, col, row, oldStatus, newStatus) {
  if (!newStatus || newStatus === oldStatus) return;
  const machine = machineOf_(sheet, col, row);
  if (!machine.id && !machine.name) return;
  const now = new Date();

  if (newStatus === 'down' || newStatus === 'maintenance') {
    if (col.since) sheet.getRange(row, col.since).setValue(now).setNumberFormat('mm/dd/yyyy h:mm am/pm');
    if (col.expectedBack) sheet.getRange(row, col.expectedBack).clearContent();
    if (col.reason) sheet.getRange(row, col.reason).clearContent();
    closeLogRow_(machine, now);          // e.g. Maintenance -> Down: close the maintenance row first
    openLogRow_(machine, newStatus, now);
    return;
  }

  // Back to Operational
  if (oldStatus === 'operational') return;
  const wasOut = oldStatus === 'down' || oldStatus === 'maintenance'
    || (col.since && sheet.getRange(row, col.since).getValue() !== '');
  if (!wasOut) return;
  if (col.lastPerformed) sheet.getRange(row, col.lastPerformed).setValue(dateOnly_(now)).setNumberFormat('mm/dd/yyyy');
  [col.since, col.expectedBack, col.reason].forEach(c => { if (c) sheet.getRange(row, c).clearContent(); });
  closeLogRow_(machine, now);
}

// A reason typed while the machine is out goes into its open Repair log row
function reasonChanged_(sheet, col, row) {
  const status = kind_(sheet.getRange(row, col.status).getValue());
  if (status !== 'down' && status !== 'maintenance') return;
  const log = logSheet_();
  const open = openLogRowFor_(log, machineOf_(sheet, col, row));
  if (!open) return;
  const reason = String(sheet.getRange(row, col.reason).getValue() || '').trim();
  log.getRange(open, 4).setValue(issueText_(status, reason));
}

function assetColumns_(sheet) {
  const headers = sheet.getRange(HEADER_ROW, 1, 1, sheet.getLastColumn()).getValues()[0]
    .map(h => String(h || '').toLowerCase().trim());
  const find = (test) => { const i = headers.findIndex(test); return i === -1 ? 0 : i + 1; };
  return {
    machineNo: find(h => h.indexOf('machine #') !== -1),
    status: find(h => h.indexOf('status') !== -1 && h.indexOf('since') === -1),
    name: find(h => h.indexOf('equipment name') !== -1),
    lastPerformed: find(h => h.indexOf('last performed') !== -1),
    since: find(h => h.indexOf('status since') !== -1),
    expectedBack: find(h => h.indexOf('expected back') !== -1),
    reason: find(h => h === 'reason')
  };
}

function machineOf_(sheet, col, row) {
  return {
    id: col.machineNo ? String(sheet.getRange(row, col.machineNo).getValue()).trim() : '',
    name: col.name ? String(sheet.getRange(row, col.name).getValue()).trim() : ''
  };
}

// ---- Repair log: A Discovery Date, B Item ID, C Item name, D Issue, E Resolution, F Resolved Date, H Downtime (days)

function logSheet_() {
  return SpreadsheetApp.getActiveSpreadsheet().getSheetByName(LOG_SHEET);
}

function issueText_(status, reason) {
  const label = status === 'down' ? 'Down' : 'Maintenance';
  return reason ? `${label}: ${reason}` : `${label} (marked on the Asset List)`;
}

function openLogRow_(machine, status, when) {
  const log = logSheet_();
  if (!log) return;
  // First empty row of the log (the table has blank rows ready to fill)
  const last = Math.max(log.getLastRow(), FIRST_DATA_ROW);
  const values = log.getRange(FIRST_DATA_ROW, 1, last - FIRST_DATA_ROW + 1, 3).getValues();
  let row = values.findIndex(r => r[0] === '' && r[2] === '');
  row = row === -1 ? last + 1 : FIRST_DATA_ROW + row;
  log.getRange(row, 1, 1, 4).setValues([[dateOnly_(when), machine.id, machine.name, issueText_(status, '')]]);
}

// The newest row for this machine with no Resolved Date yet
function openLogRowFor_(log, machine) {
  if (!log) return null;
  const last = log.getLastRow();
  if (last < FIRST_DATA_ROW) return null;
  const values = log.getRange(FIRST_DATA_ROW, 1, last - FIRST_DATA_ROW + 1, 6).getValues();
  for (let i = values.length - 1; i >= 0; i--) {
    const r = values[i];
    const sameMachine = (machine.id && String(r[1]).trim() === machine.id)
      || (!machine.id && String(r[2]).trim() === machine.name);
    if (sameMachine && r[0] !== '' && r[5] === '') return FIRST_DATA_ROW + i;
  }
  return null;
}

function closeLogRow_(machine, when) {
  const log = logSheet_();
  const row = openLogRowFor_(log, machine);
  if (!row) return;
  const resolved = dateOnly_(when);
  log.getRange(row, 6).setValue(resolved);
  const found = log.getRange(row, 1).getValue();
  if (found instanceof Date) {
    // Counted like the existing entries: found and fixed the next day = 2 days
    const days = Math.round((resolved - dateOnly_(found)) / 86400000) + 1;
    log.getRange(row, 8).setValue(days);
  }
}

function dateOnly_(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}
