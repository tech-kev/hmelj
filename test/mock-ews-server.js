// Hmelj — a stand-in Exchange server (EWS over NTLM), so server/ewsClient.js
// can be exercised end to end without a real Exchange (and without network).
//
// NTLM is played for real as far as the transport can tell: a Type1 message
// gets a Type2 challenge, the Type3 has to arrive on the SAME connection, and
// its user name has to match. The password is not verified cryptographically —
// `rejectLogin` is the knob for a wrong one.
//
// Knobs (on the returned `state`):
//   rejectLogin — answer every authenticated request with 401
//   challenge   — 'ntlm' (default); 'bare' offers NTLM without a Type2 message,
//                 'none' answers 200 like an ordinary web page, 'short' sends a
//                 truncated one
//   failNext    — the next SOAP request answers with this HTTP status
//   sent        — MIME text of every message sent
import http from 'node:http';
import https from 'node:https';
import { XMLParser } from 'fast-xml-parser';

const LISTS = ['FolderId', 'DistinguishedFolderId', 'ItemId', 'ItemChange', 'SetItemField'];
const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', removeNSPrefix: true, parseTagValue: false, isArray: (n) => LISTS.includes(n) });
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const header = (raw, name) => new RegExp(`^${name}:\\s*(.*)$`, 'im').exec(raw)?.[1]?.trim() || '';

function type2() {
  const b = Buffer.alloc(56);
  b.write('NTLMSSP\0', 0, 'latin1'); b.writeInt32LE(2, 8);
  b.writeInt32LE(56, 16); // empty target name
  b.writeInt32LE(0x00000201 | 0x00000001, 20); // unicode + NTLM
  b.write('12345678', 24, 'latin1'); b.writeInt32LE(56, 44);
  return `NTLM ${b.toString('base64')}`;
}
/** User name out of a Type3 message (security buffer at offset 36). */
function type3User(token) {
  const b = Buffer.from(token, 'base64');
  if (b.length < 64 || b.readInt32LE(8) !== 3) return '';
  const raw = b.subarray(b.readInt32LE(40), b.readInt32LE(40) + b.readInt16LE(36));
  return raw.includes(0) ? raw.toString('utf16le') : raw.toString('latin1');
}

export function startMockEws({ user = 'chef', tls = null } = {}) {
  const folders = new Map(); const items = new Map(); let seq = 0;
  const addFolder = (name, parent = 'root', dist = null) => { const id = `F/${++seq}+${name.length}=`; folders.set(id, { id, name, parent, dist }); return id; };
  const ids = {
    inbox: addFolder('Posteingang', 'root', 'inbox'), sent: addFolder('Gesendete Elemente', 'root', 'sentitems'),
    drafts: addFolder('Entwürfe', 'root', 'drafts'), trash: addFolder('Gelöschte Elemente', 'root', 'deleteditems'),
    junk: addFolder('Junk-E-Mail', 'root', 'junkemail'),
  };
  ids.projekt = addFolder('Projekt Köln'); ids.unter = addFolder('2026', ids.projekt);
  const addItem = (folder, raw, o = {}) => { const id = `I/${++seq}+x=`; items.set(id, { id, folder, raw, read: false, flag: 'NotFlagged', date: new Date().toISOString(), ck: 1, ...o }); return id; };
  const mail = (subject, text, minutes, o = {}) => addItem(o.folder || ids.inbox, [
    `From: ${o.from || 'Anna Beispiel <anna@firma.example>'}`, `To: ${o.to || 'chef@firma.example'}`, `Subject: ${subject}`,
    `Date: ${new Date(Date.now() - minutes * 6e4).toUTCString()}`, `Message-ID: <ews${seq}@firma.example>`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', text, ''].join('\r\n'),
  { date: new Date(Date.now() - minutes * 6e4).toISOString(), ...o });
  for (let i = 1; i <= 6; i++) mail(i === 1 ? '2026' : `Exchange-Mail ${i}`, i === 2 ? 'Hier steht Ananas im Text.' : `Text ${i} mit Umlaut äöü`, i * 20, { read: i > 3 });
  const state = { rejectLogin: false, challenge: 'ntlm', failNext: 0, sent: [], requests: [], oof: { state: 'Disabled', html: '', start: '', end: '' }, contacts: [{ name: 'Bärbel Exchange', email: 'baerbel@firma.example' }] };

  const folderOf = (node) => { const d = node?.DistinguishedFolderId?.[0]?.['@_Id']; return d ? [...folders.values()].find((f) => f.dist === d)?.id || d : node?.FolderId?.[0]?.['@_Id']; };
  const folderXml = (f) => { const l = [...items.values()].filter((i) => i.folder === f.id); return `<t:Folder><t:FolderId Id="${esc(f.id)}" ChangeKey="1"/><t:ParentFolderId Id="${esc(f.parent)}"/><t:FolderClass>IPF.Note</t:FolderClass><t:DisplayName>${esc(f.name)}</t:DisplayName><t:TotalCount>${l.length}</t:TotalCount><t:UnreadCount>${l.filter((i) => !i.read).length}</t:UnreadCount></t:Folder>`; };
  const addr = (v) => { const m = /^(?:"?([^"<]*?)"?\s*)?<([^>]+)>$/.exec(v) || [null, '', v]; return `<t:Mailbox><t:Name>${esc((m[1] || m[2]).trim())}</t:Name><t:EmailAddress>${esc(m[2])}</t:EmailAddress></t:Mailbox>`; };
  const itemXml = (i, mime) => `<t:Message>${mime && !i.noContent ? `<t:MimeContent CharacterSet="UTF-8">${Buffer.from(i.raw).toString('base64')}</t:MimeContent>` : ''}<t:ItemId Id="${esc(i.id)}" ChangeKey="${i.ck}"/><t:Subject>${esc(header(i.raw, 'Subject'))}</t:Subject><t:DateTimeReceived>${i.date}</t:DateTimeReceived><t:Size>${i.raw.length}</t:Size><t:HasAttachments>${/^Content-Disposition: attachment/im.test(i.raw)}</t:HasAttachments><t:DisplayTo>${esc(header(i.raw, 'To'))}</t:DisplayTo><t:Flag><t:FlagStatus>${i.flag}</t:FlagStatus></t:Flag><t:InternetMessageId>${esc(header(i.raw, 'Message-ID'))}</t:InternetMessageId><t:From>${addr(header(i.raw, 'From'))}</t:From><t:IsRead>${i.read}</t:IsRead></t:Message>`;
  const reply = (op, list) => `<m:${op}Response><m:ResponseMessages>${list.map((x) => (x === null
    ? `<m:${op}ResponseMessage ResponseClass="Error"><m:MessageText>The specified object was not found in the store.</m:MessageText><m:ResponseCode>ErrorItemNotFound</m:ResponseCode></m:${op}ResponseMessage>`
    : x.code ? `<m:${op}ResponseMessage ResponseClass="Error"><m:ResponseCode>${x.code}</m:ResponseCode></m:${op}ResponseMessage>`
    : `<m:${op}ResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode>${x}</m:${op}ResponseMessage>`)).join('')}</m:ResponseMessages></m:${op}Response>`;
  const touch = (list, fn) => list.map((n) => { const i = items.get(n['@_Id']); return i ? fn(i) : null; });

  const ops = {
    GetFolder: (r) => reply('GetFolder', [...(r.FolderIds.DistinguishedFolderId || []).map((d) => [...folders.values()].find((f) => f.dist === d['@_Id'])), ...(r.FolderIds.FolderId || []).map((d) => folders.get(d['@_Id']))].map((f) => (f ? `<m:Folders>${folderXml(f)}</m:Folders>` : null))),
    FindFolder: () => reply('FindFolder', [`<m:RootFolder TotalItemsInView="${folders.size}"><t:Folders>${[...folders.values()].map(folderXml).join('')}</t:Folders></m:RootFolder>`]),
    FindItem: (r, xml) => {
      const folder = folderOf(r.ParentFolderIds);
      if (folder === 'contacts') return reply('FindItem', [`<m:RootFolder TotalItemsInView="${state.contacts.length}" IncludesLastItemInRange="true"><t:Items>${state.contacts.map((c, n) => `<t:Contact><t:ItemId Id="C${n}" ChangeKey="1"/><t:DisplayName>${esc(c.name)}</t:DisplayName><t:EmailAddresses><t:Entry Key="EmailAddress1">${esc(c.email)}</t:Entry></t:EmailAddresses></t:Contact>`).join('')}</t:Items></m:RootFolder>`]);
      let l = [...items.values()].filter((i) => i.folder === folder);
      const cond = /<m:Restriction>([\s\S]*)<\/m:Restriction>/.exec(xml)?.[1] || '';
      if (/message:IsRead/.test(cond)) l = l.filter((i) => !i.read);
      if (/0x1090/.test(cond)) l = l.filter((i) => i.flag === 'Flagged');
      const words = [...cond.matchAll(/<t:Contains[\s\S]*?<t:Constant Value="([^"]*)"/g)].map((m) => m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&').toLowerCase());
      if (words.length) l = l.filter((i) => words.some((w) => i.raw.toLowerCase().includes(w)));
      l.sort((a, b) => (a.date < b.date ? 1 : -1));
      const v = r.IndexedPageItemView || {}; const from = Number(v['@_Offset'] || 0); const page = l.slice(from, from + Number(v['@_MaxEntriesReturned'] || 1000));
      return reply('FindItem', [`<m:RootFolder TotalItemsInView="${l.length}" IncludesLastItemInRange="${from + page.length >= l.length}"><t:Items>${page.map((i) => itemXml(i)).join('')}</t:Items></m:RootFolder>`]);
    },
    GetItem: (r, xml) => reply('GetItem', touch(r.ItemIds.ItemId, (i) => `<m:Items>${i.noItem ? '' : itemXml(i, /item:MimeContent/.test(xml))}</m:Items>`)),
    UpdateItem: (r) => reply('UpdateItem', r.ItemChanges.ItemChange.map((c) => { const i = items.get(c.ItemId[0]['@_Id']); if (!i) return null; if (i.noUpdate) return { code: i.noUpdate }; for (const f of c.Updates.SetItemField || []) { const m = f.Message || {}; if (m.IsRead !== undefined) i.read = m.IsRead === 'true'; if (m.Flag) i.flag = m.Flag.FlagStatus; } i.ck++; return `<m:Items>${itemXml(i)}</m:Items>`; })),
    MoveItem: (r) => reply('MoveItem', touch(r.ItemIds.ItemId, (i) => { items.delete(i.id); const id = addItem(folderOf(r.ToFolderId), i.raw, { read: i.read, flag: i.flag, date: i.date }); return `<m:Items>${itemXml(items.get(id))}</m:Items>`; })),
    CopyItem: (r) => reply('CopyItem', touch(r.ItemIds.ItemId, (i) => { addItem(folderOf(r.ToFolderId), i.raw, { read: i.read, flag: i.flag, date: i.date }); return ''; })),
    DeleteItem: (r) => reply('DeleteItem', touch(r.ItemIds.ItemId, (i) => { items.delete(i.id); return ''; })),
    CreateItem: (r) => { const raw = Buffer.from(String(r.Items.Message.MimeContent), 'base64').toString('utf8'); if (r['@_MessageDisposition'] !== 'SaveOnly') state.sent.push({ raw, to: r.Items.Message.ToRecipients }); const id = addItem(folderOf(r.SavedItemFolderId) || ids.sent, raw, { read: r.Items.Message.IsRead !== 'false' }); return reply('CreateItem', [`<m:Items><t:Message><t:ItemId Id="${esc(id)}" ChangeKey="1"/></t:Message></m:Items>`]); },
    CreateFolder: (r, xml) => { const id = addFolder(/<t:DisplayName>([^<]*)</.exec(xml)[1], folders.has(folderOf(r.ParentFolderId)) ? folderOf(r.ParentFolderId) : 'root'); return reply('CreateFolder', [`<m:Folders><t:Folder><t:FolderId Id="${esc(id)}" ChangeKey="1"/></t:Folder></m:Folders>`]); },
    Subscribe: () => reply('Subscribe', ['<m:SubscriptionId>S1</m:SubscriptionId><m:Watermark>1</m:Watermark>']),
    GetEvents: () => reply('GetEvents', ['<m:Notification><t:StatusEvent><t:Watermark>1</t:Watermark></t:StatusEvent></m:Notification>']),
    GetUserOofSettings: () => `<m:GetUserOofSettingsResponse><m:ResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode></m:ResponseMessage><t:OofSettings><t:OofState>${state.oof.state}</t:OofState><t:Duration><t:StartTime>${state.oof.start}</t:StartTime><t:EndTime>${state.oof.end}</t:EndTime></t:Duration><t:InternalReply><t:Message>${esc(state.oof.html)}</t:Message></t:InternalReply><t:ExternalReply><t:Message>${esc(state.oof.html)}</t:Message></t:ExternalReply></t:OofSettings></m:GetUserOofSettingsResponse>`,
    SetUserOofSettings: (r) => { const o = r.UserOofSettings; state.oof = { state: o.OofState, html: o.InternalReply?.Message || '', start: o.Duration?.StartTime, end: o.Duration?.EndTime }; return '<m:SetUserOofSettingsResponse><m:ResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode></m:ResponseMessage></m:SetUserOofSettingsResponse>'; },
  };
  ops.GetUserOofSettingsRequest = ops.GetUserOofSettings; ops.SetUserOofSettingsRequest = ops.SetUserOofSettings;

  const handler = async (req, res) => {
    let body = ''; req.setEncoding('utf8'); for await (const c of req) body += c;
    const token = /^NTLM (.*)$/.exec(req.headers.authorization || '')?.[1] || '';
    const kind = token ? Buffer.from(token, 'base64').readInt32LE(8) : 0;
    const deny = (value) => { if (value) res.setHeader('WWW-Authenticate', value); res.statusCode = 401; res.end(); };
    if (kind !== 3) {
      if (state.challenge === 'none') return res.end('<html>an ordinary page</html>');
      if (state.challenge === 'bare') return deny('Negotiate, NTLM');
      if (state.challenge === 'short') return deny('NTLM TlRMTVNTUAACAAAA');
      req.socket.challenged = true;
      return deny(kind === 1 ? type2() : 'NTLM');
    }
    if (!req.socket.challenged || state.rejectLogin || type3User(token).toLowerCase() !== user.toLowerCase()) return deny('NTLM');
    if (state.failNext) { res.statusCode = state.failNext; state.failNext = 0; return res.end('mock failure'); }
    const soap = parser.parse(body)?.Envelope?.Body || {}; const op = Object.keys(soap).find((k) => ops[k]);
    state.requests.push(op || Object.keys(soap)[0]);
    res.setHeader('Content-Type', 'text/xml; charset=utf-8');
    if (!op) { res.statusCode = 500; return res.end('unknown operation'); }
    res.end(`<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="m" xmlns:t="t"><s:Body>${ops[op](soap[op], body)}</s:Body></s:Envelope>`);
  };
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    base: `${tls ? 'https' : 'http'}://127.0.0.1:${server.address().port}/EWS/Exchange.asmx`, state, folders, items, ids, mail, server,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  })));
}
