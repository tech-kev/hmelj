// Answering an invitation from an account whose mail server cannot do it
// (server/itip.js): which address answers, and what the answer says.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-invite-'));
const { buildReply, invitedAs, answerKey } = await import('../server/itip.js');
const { parseInvitation, isActionable, parseCalendar } = await import('../server/icalendar.js');

const invite = (extra = '') => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'UID:abc@org.example', 'SEQUENCE:3',
  'DTSTART:20270114T090000Z', 'DTEND:20270114T100000Z', 'SUMMARY:Planung\\, Teil 2', ...(extra ? [extra] : []),
  'ORGANIZER;CN=Petra:mailto:petra@org.example', 'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:Trikots@Verein.example', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');

{
  const invitation = parseInvitation(invite());
  assert.ok(isActionable(invitation));
  const ical = buildReply({ invitation, me: 'trikots@verein.example', partstat: 'ACCEPTED', comment: 'Bin dabei,\nbis dann' });
  const cal = parseCalendar(ical); const ev = cal.events[0];
  assert.equal(cal.method, 'REPLY');
  assert.equal(ev.uid, 'abc@org.example');
  assert.equal(ev.sequence, 3);
  assert.equal(ev.summary, 'Planung, Teil 2');
  assert.deepEqual(ev.attendees.map((a) => [a.address, a.status]), [['trikots@verein.example', 'ACCEPTED']]);
  assert.match(ical, /COMMENT:Bin dabei\\,\\nbis dann/);
  assert.ok(!/RECURRENCE-ID/.test(ical), 'a whole series is answered as a whole');
}

for (const [line, want] of [
  ['RECURRENCE-ID:20270121T090000Z', 'RECURRENCE-ID:20270121T090000Z'],
  ['RECURRENCE-ID;TZID=Europe/Berlin:20270121T100000', 'RECURRENCE-ID:20270121T090000Z'],
  ['RECURRENCE-ID;VALUE=DATE:20270121', 'RECURRENCE-ID;VALUE=DATE:20270121'],
]) {
  const ical = buildReply({ invitation: parseInvitation(invite(line)), me: 'a@b.example', partstat: 'DECLINED' });
  assert.ok(ical.includes(want + '\r\n'), `one date of a series: ${line}`);
}

{
  const ids = [{ id: '1', email: 'info@verein.example', default: true, catchAllDomain: 'verein.example' }, { id: '2', email: 'kasse@verein.example' }];
  const acc = { type: 'imap', email: 'info@verein.example' };
  const as = (...a) => { const r = invitedAs(ids, acc, a.map((address) => ({ address }))); return [r.identity.id, r.me]; };
  assert.deepEqual(as('x@org.example', 'Kasse@verein.example'), ['2', 'kasse@verein.example'], 'an identity of its own first');
  assert.deepEqual(as('trikots@verein.example'), ['1', 'trikots@verein.example'], 'a catch-all address answers as itself');
  assert.deepEqual(as('verteiler@org.example'), ['1', 'info@verein.example'], 'a mailing list: the default identity');
}
{
  const one = parseInvitation(invite()), date = parseInvitation(invite('RECURRENCE-ID:20270121T090000Z'));
  assert.notEqual(answerKey(one), answerKey(date), 'answering one date is not answering the series');
  assert.notEqual(answerKey(one), answerKey({ ...one, sequence: 4 }), 'a changed meeting has not been answered yet');
}
{
  // Whose word a change to the calendar is taken on (server/invitations.js).
  const { senderProven } = await import('../server/invitations.js');
  const from = 'petra@org.example';
  for (const [auth, want, why] of [
    [{ verdict: 'none' }, true, 'a server that checks nothing has found nothing wrong'],
    [{ dmarc: 'pass', spf: 'fail' }, true, 'DMARC decides'],
    [{ dmarc: 'fail', spf: 'pass', spfDomain: 'org.example' }, false, 'both ways'],
    [{ spf: 'pass', spfDomain: 'bounce@mail.org.example' }, true, 'a sub-domain of the sender'],
    [{ spf: 'pass', spfDomain: 'evil.example' }, false, 'a pass for somebody else\'s domain proves nothing'],
    [{ dkim: 'pass', dkimDomain: 'notorg.example' }, false, 'nor does a similar name'],
    [{ spf: 'softfail' }, false, 'a soft failure is one'],
    [{ dkim: 'fail' }, false, 'so is a broken signature'],
  ]) assert.equal(senderProven(auth, from), want, why);
}
fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
console.log('invitation-reply: ok');
process.exit(0);
