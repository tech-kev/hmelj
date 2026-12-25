// What an invitation's card says about the calendar (public/js/inviteStatus.js).
//
//   node test/invite-status-test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const { describe } = vm.runInNewContext(`${fs.readFileSync(new URL('../public/js/inviteStatus.js', import.meta.url), 'utf8')};InviteStatus.__test`, {});
const event = { calendarId: 'c', uid: 'u', start: 1 };
const says = (calendar, method = 'REQUEST') => { const s = describe({ method, calendar }); return s && [s.text, s.button || '', !!s.link].join('|'); };

assert.equal(says(null), null, 'Exchange and Microsoft keep the calendar themselves');
assert.equal(says({ did: 'added', event }), 'Added to the calendar||true');
assert.equal(says({ did: 'updated', event }), 'Updated in the calendar||true');
assert.equal(says({ did: 'removed' }, 'CANCEL'), 'Cancelled, removed from the calendar||false');
assert.equal(says({ did: 'removed' }), 'Removed from the calendar||false', 'declined');
assert.equal(says({ did: 'added', can: 'add' }), 'Not in the calendar yet|Add to the calendar|false', 'deleted there since');
assert.equal(says({ did: 'added' }), null, 'an entry that is gone is not claimed');
assert.equal(says({ did: 'added', state: 'older', event }), 'This mail is out of date, the calendar has a newer version.||true');
assert.equal(says({ did: 'updated', state: 'cancelled' }), 'This meeting has been cancelled since.||false');
assert.match(says({ can: 'cancel', why: 'sender', event }, 'CANCEL'), /does not come from the organizer\.\|Remove from the calendar\|true/);
assert.match(says({ can: 'reply', why: 'sender', event }, 'REPLY'), /person who is answering\.\|Enter the answer/);
assert.match(says({ can: 'update', why: 'organizer', event }), /different organizer\.\|Apply the change/);
console.log('invite-status: ok');
