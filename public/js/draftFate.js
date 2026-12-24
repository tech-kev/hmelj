// Hmelj — "this draft has already been sent". The same draft can be open in two
// windows or on two devices; the server lets only one of them send it
// (server/draftFates.js) and tells the other what happened. This is what that
// other one says: a question when somebody presses Send there anyway, and a line
// in the composer the moment it happens elsewhere.
const DraftFate = (() => {
  const text = (key, fate, when) => {
    // A long list of recipients is not what the question is about.
    const to = String(fate.to || '');
    const who = to.length > 120 ? to.slice(0, 117) + '…' : to;
    return I18n.t(key).replace('{time}', () => when).replace('{to}', () => who);
  };
  const whenOf = (fate) => (fate.at ? fmtDate(fate.at, { long: true }) : '');

  function describe(fate) {
    const when = whenOf(fate);
    if (fate.state === 'discarded') return text('This draft was discarded ({time}).', fate, when);
    if (fate.state === 'unsure') return I18n.t('Hmelj restarted while this message was being sent, so there is no way to tell whether it went out. Check your Sent folder before sending it again.');
    if (fate.state === 'scheduled') return text(fate.to ? 'This draft is already scheduled ({time}, to {to}).' : 'This draft is already scheduled ({time}).', fate, when);
    return text(fate.to ? 'This draft has already been sent ({time}, to {to}).' : 'This draft has already been sent ({time}).', fate, when);
  }

  /** Asks. Cancel has the focus and is what Enter and Escape mean: a second copy
   *  cannot be taken back, a question asked twice can. */
  async function ask(fate) {
    const gone = fate.state === 'discarded';
    return await Dialog.choose(
      `${describe(fate)}\n${I18n.t(gone ? 'Send it anyway?' : 'Send it once more anyway?')}`,
      {
        title: I18n.t(gone ? 'Draft was discarded' : fate.state === 'scheduled' ? 'Already scheduled' : fate.state === 'unsure' ? 'May have been sent' : 'Already sent'),
        buttons: [{ label: I18n.t(gone ? 'Send anyway' : 'Send again'), value: 'send' }],
      },
    ) === 'send';
  }

  /**
   * Sends, and asks if the server says this draft is spoken for. Null when the
   * answer was no; every other refusal is thrown as before. The answer names
   * the send it was about, so another one in between is asked about as well.
   */
  async function send(payload, accountId) {
    let resend;
    for (;;) {
      try { return await API.send(resend ? { ...payload, resend } : payload, accountId); } catch (e) {
        if (!e.draftFate) throw e;
        if (!await ask(e.draftFate)) return null;
        resend = e.draftFate.token;
      }
    }
  }

  /** The line in the composer. No fate, or 'open' (a send taken back): no line. */
  function note(fate) {
    const box = document.getElementById('compose-note');
    if (!box) return;
    box.hidden = !fate || fate.state === 'open';
    box.querySelector('span:last-child').textContent = box.hidden ? '' : describe(fate) + ' ' + I18n.t('Your text here is kept.');
  }

  return { ask, send, note };
})();
if (typeof window !== 'undefined') window.DraftFate = DraftFate;
