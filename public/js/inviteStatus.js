// Hmelj — what became of an invitation in the calendar, on its card.
//
// The server decides and says so in `invitation.calendar` (see
// server/invitations.js#statusFor); this only puts it into words. `null` there
// is an Exchange or Microsoft account, whose own server keeps the calendar.
const InviteStatus = (() => {
  /** Why a change waits for a click instead of having happened by itself. */
  const WHY = {
    sender: {
      reply: 'Not entered by itself: the mail does not come from the person who is answering.',
      other: 'Not applied by itself: the mail does not come from the organizer.',
    },
    organizer: { other: 'Not applied by itself: the event in your calendar has a different organizer.' },
    auth: { other: 'Not applied by itself: the sender of this mail could not be confirmed.' },
  };
  const BUTTON = { add: 'Add to the calendar', update: 'Apply the change', cancel: 'Remove from the calendar', reply: 'Enter the answer' };
  const DID = {
    added: ['check', 'Added to the calendar'],
    updated: ['check', 'Updated in the calendar'],
    replied: ['check', 'Answer entered in the calendar'],
    nowhere: ['warning', 'Not in the calendar: there is none you can add events to.'],
  };

  /** `{ icon, text, link, button, setup }` for the card's calendar line, or null. */
  function describe(inv) {
    const c = inv?.calendar;
    if (!c) return null;
    const link = !!c.event;
    if (inv.method === 'REQUEST' && c.state === 'cancelled') return { icon: 'warning', text: 'This meeting has been cancelled since.' };
    if (c.can) return { icon: 'calendar', text: c.can === 'add' ? 'Not in the calendar yet' : (WHY[c.why]?.[c.can] || WHY[c.why]?.other || ''), link, button: BUTTON[c.can] };
    if (c.state === 'older') return { icon: 'warning', text: 'This mail is out of date, the calendar has a newer version.', link };
    if (c.did === 'removed') return { icon: 'check', text: inv.method === 'CANCEL' ? 'Cancelled, removed from the calendar' : 'Removed from the calendar' };
    if (c.did === 'nowhere') return { icon: 'warning', text: DID.nowhere[1], setup: true };
    if (DID[c.did] && link) return { icon: DID[c.did][0], text: DID[c.did][1], link };
    return link ? { icon: 'calendar', text: 'In the calendar', link } : null;
  }

  function html(inv) {
    const s = describe(inv);
    const c = inv?.calendar;
    // The organizer moved it after an answer was given: that answer was for
    // another time, so the buttons below are a question again.
    const moved = c?.timeChanged && !inv.answered && !c.can && c.state !== 'cancelled' && c.mine && c.mine !== 'NEEDS-ACTION';
    if (!s && !moved) return '';
    return `${s ? `<div class="mv-inv-cal">${iconHtml(s.icon)}<span class="mv-inv-cal-text">${esc(I18n.t(s.text))}</span>
      ${s.link ? `<button type="button" class="link-btn mv-inv-show">${esc(I18n.t('Show event'))}</button>` : ''}
      ${s.setup ? `<button type="button" class="link-btn mv-inv-setup">${esc(I18n.t('Set up a calendar'))}</button>` : ''}
      ${s.button ? `<button type="button" class="btn-sm mv-inv-apply">${esc(I18n.t(s.button))}</button>` : ''}</div>` : ''}
    ${moved ? `<p class="mv-inv-moved">${esc(I18n.t('The time has changed. Does it still suit you?'))}
      ${INVITE_ANSWER[c.mine] ? `<span class="mv-inv-sofar">${esc(I18n.t('Your answer so far:'))} ${esc(I18n.t(INVITE_ANSWER[c.mine]))}</span>` : ''}</p>` : ''}`;
  }

  /** The half of a toast that says what happened to the calendar. */
  function outcome(filed) {
    if (!filed) return '';
    const text = { added: 'Added to the calendar', updated: 'Updated in the calendar', removed: 'Removed from the calendar', replied: 'Answer entered in the calendar',
      cancelled: 'This meeting has been cancelled since.', nowhere: DID.nowhere[1], conflict: 'Your calendar has another organizer’s event under this identifier, it was left alone.',
      failed: 'It could not be entered in the calendar.' }[filed.did];
    return text ? I18n.t(text) : '';
  }

  /** `apply()` carries out what the button offers. */
  function bind(box, inv, { apply }) {
    box.querySelector('.mv-inv-show')?.addEventListener('click', () => Calendar.showEvent({ ...inv.calendar.event, allDay: inv.allDay }));
    box.querySelector('.mv-inv-setup')?.addEventListener('click', () => Settings.open('calendars'));
    box.querySelector('.mv-inv-apply')?.addEventListener('click', (e) => { e.currentTarget.disabled = true; apply(); });
  }

  return { html, bind, outcome, __test: { describe } };
})();
