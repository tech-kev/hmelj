// Hmelj — von der Absenderadresse zum Archivordner: „ticketnews@service.eventim.de“
// gehört nach „Eventim“.
//
// Eine Umsetzung für beide Seiten: im Browser ein gewöhnliches Skript (der
// Filter-Editor schlägt damit den Ordner vor), auf dem Server über
// server/archiveSuggestions.js, das ganze Postfächer damit durchgeht.
//
// Reine Funktionen: kein DOM, keine Importe, keine Ein- und Ausgabe.
const SenderFolders = (() => {
  // Endungen aus zwei Teilen: Dort ist der Name der dritte Teil von hinten.
  const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac', 'gv', 'or', 'ne', 'ltd', 'plc']);
  // Postfach-Anbieter: Hinter der Domain stehen lauter verschiedene Leute.
  const FREEMAIL = new Set(('gmail googlemail gmx web t-online freenet outlook hotmail live msn yahoo ymail icloud me mac aol arcor posteo mailbox '
    + 'proton protonmail pm tutanota tuta tutamail mail email online vodafone vodafonemail kabelmail unitybox 1und1 bluewin hispeed sunrise aon chello '
    + 'orange wanadoo free laposte sfr siol zoho fastmail hey duck').split(' '));
  // Nur unter diesen Endungen; „me.com“ ist Apple, „free.de“ eine Firma.
  const ONLY = { me: ['com'], mac: ['com'], pm: ['me'], live: ['com', 'de', 'at', 'fr', 'nl', 'it', 'co.uk'], free: ['fr'], orange: ['fr'], hey: ['com'],
    mail: ['com', 'de', 'ru', 'ch'], email: ['de', 'com'], online: ['de'], duck: ['com'], sunrise: ['ch'], mailbox: ['org'], vodafone: ['it'], '1und1': [], web: ['de'], aon: ['at'], sfr: ['fr'], tuta: ['com', 'io'] };

  /** Buchstaben und Ziffern, klein, Umlaute ausgeschrieben: so werden Namen verglichen. */
  const plain = (s) => String(s || '').toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .normalize('NFD').replace(/[^a-z0-9]/g, '');

  /** Die Domain, die jemandem gehört, in Name und Endung: service.eventim.de →
   *  {domain: 'eventim.de', label: 'eventim', suffix: 'de'}. null, wenn es keine ist. */
  function owner(address) {
    const host = String(address || '').toLowerCase().trim().replace(/^.*@/, '').replace(/[>\s.]+$/, '');
    const parts = host.split('.');
    if (parts.length < 2 || parts.some((p) => !p) || !/^[a-z]/.test(parts.at(-1))) return null;
    const n = parts.length > 2 && parts.at(-1).length === 2 && SECOND_LEVEL.has(parts.at(-2)) ? 3 : 2;
    const own = parts.slice(-n);
    return { domain: own.join('.'), label: own[0], suffix: own.slice(1).join('.') };
  }

  function isFreemail({ label, suffix }) {
    return FREEMAIL.has(label) && (!ONLY[label] || ONLY[label].includes(suffix));
  }

  /** Wie der Ordner heißen soll. Die Schreibweise kommt möglichst aus den Namen, mit
   *  denen die Absender selbst auftreten („PayPal“, „DHL Paket“ → „DHL“). */
  function folderName(label, names = []) {
    const want = plain(label);
    for (const name of names) {
      const words = String(name || '').split(/[\s,|/()"„“]+/).filter(Boolean);
      for (let from = 0; from < words.length; from++) {
        for (let to = from + 1; to <= Math.min(words.length, from + 4); to++) {
          const text = words.slice(from, to).join(' ').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
          if (plain(text) !== want || text === text.toLowerCase()) continue;
          // „EVENTIM“ ruft nur laut; „DHL“ und „IKEA“ heißen so.
          return text === text.toUpperCase() && text.length > 5 ? text[0] + text.slice(1).toLowerCase() : text;
        }
      }
    }
    if (label.length <= 3) return label.toUpperCase();
    return label.split('-').map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join('-');
  }

  /** Der Ordner unter `archive`, der diesen Namen schon trägt, oder null. */
  function findFolder(folders, archive, ...names) {
    const wanted = new Set(names.map(plain).filter(Boolean));
    const inside = (folders || []).filter((f) => !f.system && archive && f.path.startsWith(archive + (f.delimiter || '/')));
    return inside.find((f) => wanted.has(plain(f.path.split(f.delimiter || '/').at(-1)))) || null;
  }

  /** Was der Filter-Editor zu einer „Von“-Regel vorschlägt: {path, name, exists} oder null. */
  function suggest(value, { folders, archive, name = '' }) {
    const who = owner(value);
    if (!who || isFreemail(who) || !archive || archive.toUpperCase() === 'INBOX') return null;
    const called = folderName(who.label, [name]);
    const hit = findFolder(folders, archive, who.label, called);
    if (hit) return { path: hit.path, name: hit.path, exists: true };
    const delimiter = (folders || []).find((f) => f.delimiter)?.delimiter || '/';
    const fresh = safeName(called, delimiter);
    return { path: archive + delimiter + fresh, name: fresh, exists: false };
  }

  /** Ohne Trennzeichen (sonst wären es zwei Ordner) und ohne, was IMAP nicht erlaubt.
   *  Punkte fallen ganz weg (E.ON → EON): Dovecot trennt damit auf der Platte die
   *  Ebenen und lehnt sie im Namen ab, auch wenn es „/“ als Trennzeichen nennt.
   *  Ebenso „~“ und „#“ am Anfang. */
  const safeName = (name, delimiter = '/') => String(name || '').replace(/\./g, '').replace(/^[\s~#]+/, '').split(delimiter).join(' ').replace(/[*%"\\\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);

  /** Die Regeln, die genau diese Domains treffen: „enthält eventim.de“ allein nähme
   *  auch meineventim.de. Eine ganze Adresse trifft nur sich selbst. */
  const rulesFor = (domains) => domains.flatMap((d) => (d.includes('@') ? [{ field: 'from', op: 'is', value: d }] : [{ field: 'from', op: 'contains', value: `@${d}` }, { field: 'from', op: 'contains', value: `.${d}` }]));

  return { plain, owner, isFreemail, folderName, findFolder, suggest, safeName, rulesFor };
})();
// Siehe searchSyntax.js: Erst diese Zeile macht dieselbe Datei auch als Modul nutzbar.
globalThis.SenderFolders = SenderFolders;
