/**
 * Machine status tracker for the "[RBD] Equipment Maintenance" Google Sheet.
 * The same file runs in two places (this file is the copy kept for reference):
 *  - Inside the sheet (Extensions > Apps Script): onEdit, for changes typed in the sheet.
 *  - A separate project owned by the app's admin, deployed as a web app: doPost, for changes from the app.
 *    The sheet's owner is the only one who can publish a web app from inside the sheet, so the app's link
 *    lives in its own project and opens the sheet by SPREADSHEET_ID with the admin's edit access.
 *
 * When a machine's status changes on the Asset List tab, typed in the sheet or sent from the RBD app:
 *  - Down or Maintenance: "Status since" gets the date and time, the old "Expected back" and "Reason"
 *    are cleared, and a row is opened in the Repair log (Discovery Date, Item ID, Item name, Issue).
 *  - Back to Operational: "Last performed date" gets today's date, "Status since", "Expected back"
 *    and "Reason" are cleared, and the open Repair log row gets its Resolved Date and Downtime (days).
 * Typing a "Reason" copies it into the open Repair log row's Issue. Every change stamps "Last update".
 *
 * The RBD app (rbd-weld.vercel.app/machine.html) posts changes to doPost below. Each request carries the
 * worker's sign-in token from the app; it is checked with Firebase, and only operator or admin accounts can
 * change a machine. Notes, parts, repair cost and who made the change go in the Repair log; photos are
 * saved to a "Machine photos" folder in the Drive of the account the web app runs as, with their links in
 * the Repair log.
 *
 * The Machine Map reads these columns from the Asset List. Columns are found by their heading in
 * row 2, so they can be moved; missing ones ("Last update", and "Parts used", "Photos", "Updated by"
 * in the Repair log) are added at the end the first time they're needed.
 */

// The [RBD] Equipment Maintenance sheet (used when this runs outside the sheet, as the app's web app)
const SPREADSHEET_ID = '1EB0YOVXuM26vHOcMiU4pZQzsPChS71WEl-pCQXfdCdI';
const ASSET_SHEET = 'Asset List';
const LOG_SHEET = 'Repair log';
const HEADER_ROW = 2;
const FIRST_DATA_ROW = 3;

// The app's public Firebase web settings (the same values are in the app's firebase-config.js)
const FIREBASE_API_KEY = 'AIzaSyAFP9Wty10DiIEw8mJmroJrfS7Hs01iqEk';
const FIREBASE_PROJECT = 'rbd-mrt';
const WRITER_ROLES = ['operator', 'admin'];
const PHOTO_FOLDER = 'Machine photos';
const MAX_PHOTO_BYTES = 8 * 1024 * 1024;

// ---------------------------------------------------------------- Typed in the sheet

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
      touch_(sheet, col, row, new Date());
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
    if (col.since) setWithFormat_(sheet.getRange(row, col.since), now, 'mm/dd/yyyy h:mm am/pm');
    if (col.expectedBack) sheet.getRange(row, col.expectedBack).clearContent();
    if (col.reason) sheet.getRange(row, col.reason).clearContent();
    closeLogRow_(machine, now);          // e.g. Maintenance -> Down: close the maintenance row first
    openLogRow_(machine, newStatus, now);
    touch_(sheet, col, row, now);
    return;
  }

  // Back to Operational
  if (oldStatus === 'operational') return;
  const wasOut = oldStatus === 'down' || oldStatus === 'maintenance'
    || (col.since && sheet.getRange(row, col.since).getValue() !== '');
  if (!wasOut) return;
  if (col.lastPerformed) setWithFormat_(sheet.getRange(row, col.lastPerformed), dateOnly_(now), 'mm/dd/yyyy');
  [col.since, col.expectedBack, col.reason].forEach(c => { if (c) sheet.getRange(row, c).clearContent(); });
  closeLogRow_(machine, now);
  touch_(sheet, col, row, now);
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

// "Last update" = the last time anyone changed or noted something on this machine (the map flags old ones)
function touch_(sheet, col, row, when) {
  if (col.lastUpdate) setWithFormat_(sheet.getRange(row, col.lastUpdate), when, 'mm/dd/yyyy h:mm am/pm');
}

function headersOf_(sheet) {
  return sheet.getRange(HEADER_ROW, 1, 1, sheet.getLastColumn()).getValues()[0]
    .map(h => String(h || '').toLowerCase().trim());
}

function assetColumns_(sheet) {
  const headers = headersOf_(sheet);
  const find = (test) => { const i = headers.findIndex(test); return i === -1 ? 0 : i + 1; };
  return {
    machineNo: find(h => h.indexOf('machine #') !== -1),
    status: find(h => h.indexOf('status') !== -1 && h.indexOf('since') === -1),
    name: find(h => h.indexOf('equipment name') !== -1),
    lastPerformed: find(h => h.indexOf('last performed') !== -1),
    since: find(h => h.indexOf('status since') !== -1),
    expectedBack: find(h => h.indexOf('expected back') !== -1),
    reason: find(h => h === 'reason'),
    lastUpdate: find(h => h === 'last update')
  };
}

function machineOf_(sheet, col, row) {
  return {
    id: col.machineNo ? String(sheet.getRange(row, col.machineNo).getValue()).trim() : '',
    name: col.name ? String(sheet.getRange(row, col.name).getValue()).trim() : ''
  };
}

// ---------------------------------------------------------------- Repair log
// A Discovery Date, B Item ID, C Item name, D Issue, E Resolution, F Resolved Date, H Downtime (days), J Repair cost

// The sheet this runs in, or the one named by SPREADSHEET_ID when running as the app's web app
function book_() {
  return SpreadsheetApp.getActiveSpreadsheet() || SpreadsheetApp.openById(SPREADSHEET_ID);
}

function logSheet_() {
  return book_().getSheetByName(LOG_SHEET);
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

// Set a value and its number format. Columns the sheet's table already types (dates, currency) refuse a
// format change; they keep their own format, so that error is skipped.
function setWithFormat_(range, value, format) {
  range.setValue(value);
  try {
    range.setNumberFormat(format);
  } catch (err) {
    // typed table column
  }
  return range;
}

// ---------------------------------------------------------------- From the RBD app

function doGet() {
  return json_({ ok: true, service: 'RBD machine status' });
}

function doPost(e) {
  let result;
  try {
    const req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const user = verifyUser_(req.idToken);
    const lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      result = applyAppUpdate_(req, user);
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    result = { ok: false, error: String((err && err.message) || err) };
  }
  return json_(result);
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// The app sends the worker's Firebase sign-in token. Firebase confirms it, and the worker's role must allow changes.
function verifyUser_(idToken) {
  if (!idToken) throw new Error('Sign in to the RBD app first.');
  const lookup = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_API_KEY, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ idToken: idToken }),
    muteHttpExceptions: true
  });
  if (lookup.getResponseCode() !== 200) throw new Error('Your sign-in has expired. Sign in again and retry.');
  const account = (JSON.parse(lookup.getContentText()).users || [])[0];
  if (!account || !account.email || !account.localId) throw new Error('Your sign-in could not be checked. Sign in again and retry.');

  // Read the worker's own role document with their token, so Firestore's rules apply
  const userDoc = UrlFetchApp.fetch(
    `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT}/databases/(default)/documents/users/${account.localId}`,
    { headers: { Authorization: 'Bearer ' + idToken }, muteHttpExceptions: true });
  let role = '';
  if (userDoc.getResponseCode() === 200) {
    const fields = JSON.parse(userDoc.getContentText()).fields || {};
    role = (fields.role && fields.role.stringValue) || '';
  }
  if (WRITER_ROLES.indexOf(role) === -1) {
    throw new Error('Your account can view machines but not change them. Ask an admin for operator access.');
  }
  return { email: account.email, name: account.email.split('@')[0] };
}

function clean_(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
}

// "2026-12-03" from the app's date box -> a date
function parseDay_(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
}

// Write the status the way the sheet's dropdown spells it
function statusLabel_(cell, kind) {
  const fallback = { down: 'Down', maintenance: 'Maintenance', operational: 'Operational' }[kind];
  const rule = cell.getDataValidation();
  if (!rule) return fallback;
  const args = rule.getCriteriaValues();
  const options = Array.isArray(args[0]) ? args[0] : [];
  const match = options.find(o => kind_(o) === kind);
  return match || fallback;
}

function findMachineRow_(sheet, col, machineNo) {
  const last = sheet.getLastRow();
  if (!col.machineNo || last < FIRST_DATA_ROW) return 0;
  const ids = sheet.getRange(FIRST_DATA_ROW, col.machineNo, last - FIRST_DATA_ROW + 1, 1).getValues();
  const i = ids.findIndex(r => String(r[0]).trim() === machineNo);
  return i === -1 ? 0 : FIRST_DATA_ROW + i;
}

// Add a heading at the end of row 2 if it isn't there yet; returns its column
function ensureColumn_(sheet, heading) {
  const headers = headersOf_(sheet);
  const i = headers.indexOf(heading.toLowerCase());
  if (i !== -1) return i + 1;
  let last = headers.length;
  while (last > 0 && headers[last - 1] === '') last--;
  sheet.getRange(HEADER_ROW, last + 1).setValue(heading);
  return last + 1;
}

function logColumns_(log) {
  return {
    parts: ensureColumn_(log, 'Parts used'),
    photos: ensureColumn_(log, 'Photos'),
    by: ensureColumn_(log, 'Updated by')
  };
}

// Add a line of text under what a cell already holds
function appendLine_(range, line) {
  const current = String(range.getValue() || '').trim();
  range.setValue(current ? current + '\n' + line : line);
}

// What the app sent (note, parts, cost, photo, who) goes on the machine's open Repair log row
function addToLogRow_(log, row, extra, what, when) {
  const lc = logColumns_(log);
  const day = Utilities.formatDate(when, Session.getScriptTimeZone(), 'MM/dd');
  if (extra.note) appendLine_(log.getRange(row, 5), `${day} ${extra.who} (${what}): ${extra.note}`);
  if (extra.parts) appendLine_(log.getRange(row, lc.parts), extra.parts);
  if (extra.photoUrl) appendLine_(log.getRange(row, lc.photos), extra.photoUrl);
  if (extra.cost > 0) {
    const costCell = log.getRange(row, 10);
    const before = parseFloat(String(costCell.getValue()).replace(/[^0-9.\-]/g, '')) || 0;
    // Repair cost is a currency column in the log's table, which formats it (and refuses a format change)
    costCell.setValue(before + extra.cost);
  }
  const byCell = log.getRange(row, lc.by);
  const names = String(byCell.getValue() || '').split(/,\s*/).filter(Boolean);
  if (names.indexOf(extra.who) === -1) byCell.setValue(names.concat(extra.who).join(', '));
}

// "Machine photos / #10 Double Cutter #2" in the Drive of the account the web app runs as
function photoFolder_(machine) {
  const home = DriveApp.getRootFolder();
  const top = home.getFoldersByName(PHOTO_FOLDER);
  const root = top.hasNext() ? top.next() : home.createFolder(PHOTO_FOLDER);
  const label = `#${machine.id} ${machine.name}`.trim();
  const sub = root.getFoldersByName(label);
  return sub.hasNext() ? sub.next() : root.createFolder(label);
}

function savePhoto_(photo, machine, when) {
  const type = String(photo.type || 'image/jpeg');
  if (type.indexOf('image/') !== 0) throw new Error('The photo must be an image.');
  const bytes = Utilities.base64Decode(String(photo.data || ''));
  if (!bytes.length) throw new Error('The photo was empty.');
  if (bytes.length > MAX_PHOTO_BYTES) throw new Error('The photo is too large.');
  const stamp = Utilities.formatDate(when, Session.getScriptTimeZone(), 'yyyy-MM-dd HHmm');
  const ext = type === 'image/png' ? 'png' : 'jpg';
  const file = photoFolder_(machine).createFile(Utilities.newBlob(bytes, type, `${machine.name} ${stamp}.${ext}`));
  return file.getUrl();
}

function cellText_(sheet, row, column, format) {
  if (!column) return '';
  const value = sheet.getRange(row, column).getValue();
  if (value instanceof Date) return Utilities.formatDate(value, Session.getScriptTimeZone(), format);
  return String(value == null ? '' : value).trim();
}

function readMachine_(sheet, col, row) {
  return {
    machineNo: cellText_(sheet, row, col.machineNo),
    name: cellText_(sheet, row, col.name),
    status: cellText_(sheet, row, col.status),
    since: cellText_(sheet, row, col.since, 'MM/dd/yyyy h:mm a'),
    expectedBack: cellText_(sheet, row, col.expectedBack, 'MM/dd/yyyy'),
    reason: cellText_(sheet, row, col.reason),
    lastPerformed: cellText_(sheet, row, col.lastPerformed, 'MM/dd/yyyy'),
    lastUpdate: cellText_(sheet, row, col.lastUpdate, 'MM/dd/yyyy h:mm a')
  };
}

// One change from the app: report a problem, update an open job, or mark it fixed
function applyAppUpdate_(req, user) {
  const sheet = book_().getSheetByName(ASSET_SHEET);
  const log = logSheet_();
  if (!sheet || !log) throw new Error('The Asset List or Repair log tab is missing.');
  ensureColumn_(sheet, 'Last update');
  const col = assetColumns_(sheet);
  if (!col.status || !col.machineNo) throw new Error('The Asset List has no Machine # or Status column.');

  const machineNo = clean_(req.machineNo, 20);
  const row = findMachineRow_(sheet, col, machineNo);
  if (!row) throw new Error(`Machine #${machineNo} is not on the Asset List.`);
  const newStatus = kind_(req.status);
  if (!newStatus) throw new Error('Pick Operational, Maintenance or Down.');

  const statusCell = sheet.getRange(row, col.status);
  const oldStatus = kind_(statusCell.getValue());
  if (newStatus === 'operational' && oldStatus === 'operational') throw new Error('This machine is already Operational.');

  const reason = clean_(req.reason, 300);
  const expectedBack = parseDay_(req.expectedBack);
  const cost = Math.max(0, parseFloat(req.cost) || 0);
  if ((newStatus === 'down' || newStatus === 'maintenance') && newStatus !== oldStatus && !reason) {
    throw new Error(newStatus === 'down' ? 'Say why the machine is down.' : 'Say what maintenance is being done.');
  }

  const machine = machineOf_(sheet, col, row);
  const now = new Date();
  // Save the photo first: if that fails, nothing in the sheet has changed
  const photoUrl = req.photo && req.photo.data ? savePhoto_(req.photo, machine, now) : '';
  const extra = { note: clean_(req.note, 1000), parts: clean_(req.parts, 300), cost: cost, photoUrl: photoUrl, who: user.name };
  const label = newStatus === 'down' ? 'Down' : newStatus === 'maintenance' ? 'Maintenance' : 'Operational';

  if (newStatus === oldStatus) {
    // Still down / still in maintenance: an update on the open job
    let open = openLogRowFor_(log, machine);
    if (!open) {
      openLogRow_(machine, newStatus, now);
      open = openLogRowFor_(log, machine);
    }
    if (reason && col.reason) {
      sheet.getRange(row, col.reason).setValue(reason);
      log.getRange(open, 4).setValue(issueText_(newStatus, reason));
    }
    if (expectedBack && col.expectedBack) setWithFormat_(sheet.getRange(row, col.expectedBack), expectedBack, 'mm/dd/yyyy');
    addToLogRow_(log, open, extra, 'still ' + label, now);
  } else if (newStatus === 'operational') {
    const open = openLogRowFor_(log, machine);
    if (open) addToLogRow_(log, open, extra, 'fixed', now);
    statusCell.setValue(statusLabel_(statusCell, newStatus));
    statusChanged_(sheet, col, row, oldStatus, newStatus);
  } else {
    // Operational -> out, or Maintenance <-> Down: closes any open row and opens a new one
    statusCell.setValue(statusLabel_(statusCell, newStatus));
    statusChanged_(sheet, col, row, oldStatus, newStatus);
    if (col.reason) sheet.getRange(row, col.reason).setValue(reason);
    reasonChanged_(sheet, col, row);
    if (expectedBack && col.expectedBack) setWithFormat_(sheet.getRange(row, col.expectedBack), expectedBack, 'mm/dd/yyyy');
    const open = openLogRowFor_(log, machine);
    if (open) addToLogRow_(log, open, extra, label, now);
  }
  touch_(sheet, col, row, now);
  return { ok: true, machine: readMachine_(sheet, col, row) };
}
