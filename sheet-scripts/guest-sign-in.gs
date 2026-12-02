/**
 * Guest sign-in for the RBD app (rbd-weld.vercel.app/guest). This file is the copy kept for reference;
 * it runs inside a Google Sheet (Extensions > Apps Script) owned by the app's admin.
 *
 * Setup, once:
 *  1. Make a new Google Sheet, open Extensions > Apps Script, paste this file in and save.
 *  2. Run "setup" and allow the permissions. It adds the tabs and the 5-minute check.
 *  3. Fill in the Staff tab: one row per reason and person (someone under two reasons gets two rows).
 *     The reasons are what a guest picks from, in the order they first appear. Emails on the Backup tab
 *     get every guest notice; it can be empty. Only guests who pick "Other" are asked who they are visiting.
 *  4. Services > add "Gmail API". In appsscript.json set oauthScopes to spreadsheets,
 *     script.scriptapp, gmail.send and userinfo.email, so the script can send mail but not read it.
 *  5. Deploy > New deployment > Web app, execute as Me, access Anyone. Put its /exec link in guest.html.
 * After changing this file, deploy a New version of the same deployment so the link stays the same.
 *
 * Each sign-in adds a row to Visitors and emails everyone listed for that reason, or only
 * the person picked under Other, plus everyone on Backup. The email says which door the guest is at.
 * Each person's email has their own Accept link. The first to accept is assigned, and everyone who got
 * the email is told in the same thread.
 * After an hour the guest is emailed a reminder with a link to sign out or say they are still here (which
 * starts another hour). 15 minutes after an unanswered reminder they are signed out automatically
 * ("Signed out by" says Automatic, so it isn't proof that they left).
 * Keep the Visitors columns in this order.
 *
 * The web app is open to anyone with the link, so it never returns staff emails, guests are only emailed
 * fixed wording, and sign-ins are capped.
 */

const APP_URL = 'https://rbd-weld.vercel.app/guest';
const STAFF_SHEET = 'Staff';
const BACKUP_SHEET = 'Backup';
const VISITORS_SHEET = 'Visitors';
const HEADINGS = {
  [STAFF_SHEET]: ['Reason', 'Name', 'Email'],
  [BACKUP_SHEET]: ['Email'],
  [VISITORS_SHEET]: ['Signed in', 'Name', 'Company', 'Phone', 'Reason', 'Visiting', 'Guest email', 'Emailed',
    'Reminder time', 'Last said still here', 'Signed out', 'Signed out by', 'Notes', 'Visit code',
    'Entrance', 'Accepted by', 'Accepted', 'Accept codes']
};
const COL = { signedIn: 1, name: 2, company: 3, phone: 4, reason: 5, visiting: 6, guestEmail: 7, emailed: 8,
  reminded: 9, stillHere: 10, signedOut: 11, signedOutBy: 12, notes: 13, code: 14,
  entrance: 15, acceptedBy: 16, accepted: 17, acceptCodes: 18 };
// The reason whose guests are asked who they are visiting
const OTHER = 'Other';
const NOT_SURE = 'Not sure / not listed';
const REMIND_AFTER_MIN = 60;
const SIGN_OUT_AFTER_MIN = 15;
// Most sign-ins accepted in 10 minutes, so the page can't be used to flood inboxes
const MAX_PER_10_MIN = 15;

function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  Object.keys(HEADINGS).forEach(name => {
    if (ss.getSheetByName(name)) return;
    const sheet = ss.insertSheet(name);
    sheet.getRange(1, 1, 1, HEADINGS[name].length).setValues([HEADINGS[name]]).setFontWeight('bold');
    sheet.setFrozenRows(1);
  });
  // Signed in, Reminder time, Last said still here, Signed out, Accepted: show the time as well as the date
  ss.getSheetByName(VISITORS_SHEET).getRangeList(['A2:A', 'I2:K', 'Q2:Q']).setNumberFormat('mmm d, yyyy h:mm am/pm');
  const hasTrigger = ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'checkVisits');
  if (!hasTrigger) ScriptApp.newTrigger('checkVisits').timeBased().everyMinutes(5).create();
}

// ---------------------------------------------------------------- From the guest page

// The reasons a guest can pick, with the names under Other. No emails.
function doGet() {
  try {
    const reasons = [];
    staff_().forEach(s => {
      let entry = reasons.find(r => r.reason === s.reason);
      if (!entry) reasons.push(entry = { reason: s.reason, hosts: [] });
      if (s.reason === OTHER) entry.hosts.push(s.name);
    });
    return json_({ ok: true, reasons: reasons, notSure: NOT_SURE });
  } catch (err) {
    console.error(err);
    return json_({ ok: false, error: 'The staff list could not be loaded.' });
  }
}

function doPost(e) {
  let result;
  try {
    const req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (!/^[0-9a-f]{32}$/.test(String(req.code || ''))) throw userError_('This visit link is not valid.');
    if (req.action === 'signIn') result = signIn_(req);
    else if (req.action === 'signOut') result = withLock_(() => signOut_(req.code));
    else if (req.action === 'stillHere') result = withLock_(() => stillHere_(req.code));
    else if (req.action === 'accept') result = accept_(req.code);
    else if (req.action === 'acceptStatus') result = { ok: true, guest: acceptStatus_(req.code) };
    else if (req.action === 'status') result = { ok: true, visit: status_(req.code) };
    else throw userError_('Unknown request.');
  } catch (err) {
    console.error(err);
    result = { ok: false, error: err.forUser ? err.message : 'Something went wrong. Please try again.' };
  }
  return json_(result);
}

function signIn_(req) {
  const entry = {
    name: clean_(req.name, 80),
    company: clean_(req.company, 80),
    phone: clean_(req.phone, 30),
    reason: clean_(req.reason, 200),
    visiting: clean_(req.visiting, 80),
    email: clean_(req.email, 120),
    entrance: req.door === 'side' ? 'Side shipping door' : 'Front door'
  };
  if (!entry.name || !entry.company || !entry.phone || !entry.reason) throw userError_('Please fill in every box.');
  if (entry.phone.replace(/\D/g, '').length < 7) throw userError_('Check your phone number.');
  if (entry.email && !/^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/.test(entry.email)) throw userError_('Check your email address.');
  const group = staff_().filter(s => s.reason === entry.reason);
  if (!group.length) throw userError_('Pick a reason for your visit from the list.');
  if (entry.reason !== OTHER) entry.visiting = '';
  const host = group.find(s => s.name === entry.visiting);
  if (entry.reason === OTHER && !host && entry.visiting !== NOT_SURE) throw userError_('Pick who you are visiting from the list.');

  const to = [...new Set((host ? [host] : group).map(s => s.email).concat(backups_()).map(a => a.toLowerCase()))];
  // Sending the same visit twice (a retry on bad signal) doesn't add it twice
  const found = withLock_(() => {
    const existing = findVisit_(req.code);
    if (existing) return existing;
    const now = new Date();
    const recent = visits_().filter(v => now - v.signedIn < 10 * 60000).length;
    if (recent >= MAX_PER_10_MIN) throw userError_('Too many check-ins right now. Please call the person you are visiting.');
    const sheet = visitorsSheet_();
    const row = sheet.getLastRow() + 1;
    sheet.getRange(row, 1, 1, HEADINGS[VISITORS_SHEET].length).setValues([[now, asText_(entry.name), asText_(entry.company),
      asText_(entry.phone), asText_(entry.reason), asText_(entry.visiting), asText_(entry.email), '', '', '', '', '', '', asText_(req.code),
      entry.entrance, '', '', asText_(to.map(address => `${newCode_()} ${address}`).join(', '))]]);
    SpreadsheetApp.flush();
    return findVisit_(req.code);
  });

  let emailed = !!found.emailed;
  if (!emailed) {
    const people = acceptCodes_(found);
    const body = `${found.name} from ${found.company} has checked in at the ${found.entrance.toLowerCase()}.\n\n`
      + `Entrance: ${found.entrance}\nReason: ${found.reason}\n${found.visiting ? `Visiting: ${found.visiting}\n` : ''}Phone: ${found.phone}\nTime: ${time_(found.signedIn)}\n\n`
      + (host ? `The guest asked for ${host.name}.`
        : `${entry.visiting ? 'The guest was not sure who to ask for. ' : ''}Everyone listed for ${entry.reason} gets this email.`);
    people.forEach(p => {
      p.sent = send_(p.email, subject_(found), body, { button: { label: 'Accept', link: `${APP_URL}?accept=${p.code}` }, reference: p.reference });
    });
    const sent = people.filter(p => p.sent).map(p => p.email);
    emailed = sent.length > 0;
    const failed = people.map(p => p.email).filter(address => sent.indexOf(address) === -1);
    const sheet = visitorsSheet_();
    const row = findVisit_(req.code).row;
    sheet.getRange(row, COL.emailed).setValue(sent.join(', '));
    // Gmail's thread for each email, so the acceptance goes in the same one
    sheet.getRange(row, COL.acceptCodes).setValue(asText_(people.map(p => `${p.code} ${p.email}${p.sent ? ' ' + p.sent.threadId : ''}`).join(', ')));
    if (!people.length) sheet.getRange(row, COL.notes).setValue('No one to email: fill in the Staff and Backup tabs');
    else sheet.getRange(row, COL.notes).setValue(failed.length ? 'Not emailed: ' + failed.join(', ') : '');
  }
  return { ok: true, emailed: emailed, visit: status_(req.code) };
}

function signOut_(code) {
  const visit = findVisit_(code);
  if (!visit) throw userError_('This visit was not found.');
  if (!visit.signedOut) markSignedOut_(visit.row, 'Guest');
  SpreadsheetApp.flush();
  return { ok: true, visit: status_(code) };
}

// The guest answered the reminder: the hour starts again. Too late once they are signed out.
function stillHere_(code) {
  const visit = findVisit_(code);
  if (!visit) throw userError_('This visit was not found.');
  if (!visit.signedOut) {
    visitorsSheet_().getRange(visit.row, COL.reminded, 1, 2).setValues([['', new Date()]]);
    SpreadsheetApp.flush();
  }
  return { ok: true, visit: status_(code) };
}

// ---------------------------------------------------------------- Accepting a guest

// The people emailed about a visit, each with the code in their own Accept link and what keeps their emails in one thread
function acceptCodes_(visit) {
  return String(visit.acceptCodes || '').split(', ').filter(Boolean).map((entry, i) => {
    const [code, email, threadId] = entry.split(' ');
    return { code: code, email: email, threadId: threadId, reference: `<guest-${visit.signedIn.getTime()}-${i}@rbd-weld.vercel.app>` };
  });
}

function findAccept_(code) {
  for (const visit of visits_()) {
    const person = acceptCodes_(visit).find(p => p.code === code);
    if (person) {
      const staff = staff_().find(s => s.email.toLowerCase() === person.email);
      return { visit: visit, you: staff ? staff.name : person.email };
    }
  }
  return null;
}

// What an Accept link shows; the code in it is what lets them see it
function acceptStatus_(code) {
  const found = findAccept_(code);
  if (!found) return null;
  const visit = found.visit;
  return {
    you: found.you,
    name: visit.name,
    company: visit.company,
    phone: visit.phone,
    reason: visit.reason,
    entrance: visit.entrance,
    signedIn: time_(visit.signedIn),
    signedOut: visit.signedOut ? time_(visit.signedOut) : '',
    acceptedBy: visit.acceptedBy,
    accepted: visit.accepted ? time_(visit.accepted) : ''
  };
}

// The first to accept is assigned; everyone else emailed is told who it is
function accept_(code) {
  const taken = withLock_(() => {
    const found = findAccept_(code);
    if (!found) throw userError_('This link is not valid.');
    if (found.visit.acceptedBy || found.visit.signedOut) return null;
    visitorsSheet_().getRange(found.visit.row, COL.acceptedBy, 1, 2).setValues([[asText_(found.you), new Date()]]);
    SpreadsheetApp.flush();
    return found;
  });
  if (taken) {
    const visit = taken.visit;
    const body = `${taken.you} has accepted ${visit.name} from ${visit.company} and is assigned to meet them at the ${visit.entrance.toLowerCase()}.`;
    const failed = acceptCodes_(visit).filter(p => !send_(p.email, 'Re: ' + subject_(visit), body, { reference: p.reference, threadId: p.threadId })).map(p => p.email);
    if (failed.length) {
      const now = findAccept_(code).visit;
      visitorsSheet_().getRange(now.row, COL.notes).setValue(asText_((now.notes ? now.notes + '; ' : '') + 'Acceptance not emailed: ' + failed.join(', ')));
    }
  }
  return { ok: true, guest: acceptStatus_(code) };
}

function subject_(visit) {
  return `Guest at the ${visit.entrance.toLowerCase()}: ${visit.name} (${visit.company})`;
}

function newCode_() {
  return Utilities.getUuid().replace(/-/g, '');
}

// ---------------------------------------------------------------- The guest's visit

// What the guest's own page shows; the visit code is what lets them see it
function status_(code) {
  const visit = findVisit_(code);
  if (!visit) return null;
  return {
    name: visit.name,
    visiting: visit.visiting,
    signedIn: time_(visit.signedIn),
    reminded: !!visit.reminded,
    signedOut: visit.signedOut ? time_(visit.signedOut) : '',
    automatic: visit.signedOutBy === 'Automatic'
  };
}

// ---------------------------------------------------------------- Every 5 minutes

function checkVisits() {
  const reminders = withLock_(() => {
    const due = [];
    const now = new Date();
    const sheet = visitorsSheet_();
    visits_().filter(v => !v.signedOut).forEach(v => {
      if (!v.reminded) {
        if (now - (v.stillHere || v.signedIn) < REMIND_AFTER_MIN * 60000) return;
        sheet.getRange(v.row, COL.reminded).setValue(now);
        if (v.guestEmail) due.push(v);
      } else if (now - v.reminded >= SIGN_OUT_AFTER_MIN * 60000) {
        markSignedOut_(v.row, 'Automatic');
      }
    });
    SpreadsheetApp.flush();
    return due;
  });
  reminders.forEach(v => {
    const sent = send_(v.guestEmail, 'Are you still at RBD Packaging?',
      'You are checked in as a guest at RBD Packaging.\n\n'
      + `Please open this link to check out, or to tell us you are still here:\n${APP_URL}?visit=${v.code}\n\n`
      + `If you do not answer in the next ${SIGN_OUT_AFTER_MIN} minutes, you will be checked out automatically.`);
    if (!sent) visitorsSheet_().getRange(v.row, COL.notes).setValue(asText_((v.notes ? v.notes + '; ' : '') + 'Reminder email not sent'));
  });
}

// ---------------------------------------------------------------- Helpers

function visitorsSheet_() {
  return SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VISITORS_SHEET);
}

function rows_(name, columns) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  const last = sheet.getLastRow();
  return last < 2 ? [] : sheet.getRange(2, 1, last - 1, columns).getValues();
}

function staff_() {
  return rows_(STAFF_SHEET, 3)
    .map(r => ({ reason: clean_(r[0], 80), name: clean_(r[1], 80), email: clean_(r[2], 120) }))
    .filter(s => s.reason && s.name && s.email);
}

function backups_() {
  return rows_(BACKUP_SHEET, 1).map(r => clean_(r[0], 120)).filter(Boolean);
}

function visits_() {
  return rows_(VISITORS_SHEET, HEADINGS[VISITORS_SHEET].length).map((r, i) => {
    const visit = { row: i + 2 };
    Object.keys(COL).forEach(key => { visit[key] = r[COL[key] - 1]; });
    return visit;
  }).filter(v => v.code && v.signedIn instanceof Date);
}

function findVisit_(code) {
  return visits_().find(v => v.code === code) || null;
}

function markSignedOut_(row, by) {
  visitorsSheet_().getRange(row, COL.signedOut, 1, 2).setValues([[new Date(), by]]);
}

// One address per email, so a bad address can't stop the others. Sent as raw mail because only that can
// set the headers and thread that keep a visit's emails together. Returns the sent message, or null.
function send_(to, subject, body, options) {
  try {
    const { button, reference, threadId } = options || {};
    const html = `<div style="font-family:Arial,sans-serif;font-size:15px">${escape_(body).replace(/\n/g, '<br>')}`
      + (button ? `<p style="margin:24px 0"><a href="${button.link}" style="background:#2563eb;color:#ffffff;padding:12px 28px;`
        + `border-radius:8px;text-decoration:none;font-weight:bold">${button.label}</a></p>` : '') + '</div>';
    const text = body + (button ? `\n\n${button.label}: ${button.link}` : '');
    const boundary = newCode_();
    const part = (type, content) => [`--${boundary}`, `Content-Type: ${type}; charset=UTF-8`, 'Content-Transfer-Encoding: base64', '',
      base64_(content).match(/.{1,76}/g).join('\r\n')];
    const mime = [
      `From: RBD Guest Check-in <${Session.getEffectiveUser().getEmail()}>`,
      `To: ${to}`,
      `Subject: ${encodeHeader_(subject)}`,
      // Gmail replaces our Message-ID, so both emails point to the same made-up one
      ...(reference ? [`In-Reply-To: ${reference}`, `References: ${reference}`] : []),
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      ...part('text/plain', text),
      ...part('text/html', html),
      `--${boundary}--`
    ].join('\r\n');
    const message = { raw: Utilities.base64EncodeWebSafe(mime) };
    if (threadId) message.threadId = threadId;
    return Gmail.Users.Messages.send(message, 'me');
  } catch (err) {
    console.error(err);
    return null;
  }
}

function base64_(text) {
  return Utilities.base64Encode(text, Utilities.Charset.UTF_8);
}

// Encoded in short pieces, as mail headers require, so any name is safe in a subject
function encodeHeader_(text) {
  const letters = [...text];
  const pieces = [];
  while (letters.length) pieces.push(`=?UTF-8?B?${base64_(letters.splice(0, 10).join(''))}?=`);
  return pieces.join('\r\n ');
}

function escape_(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function time_(date) {
  return Utilities.formatDate(date, SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone(), 'MMM d, h:mm a');
}

// Stored as plain text, so a typed "=..." can't run as a formula and a code of digits stays text
function asText_(value) {
  return value ? "'" + value : '';
}

function clean_(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
}

// An error whose message is meant for the guest
function userError_(message) {
  const err = new Error(message);
  err.forUser = true;
  return err;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
