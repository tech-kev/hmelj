// Helfer für das Zurückholen mit Schlüssel (server/scheduledSend.js#recallWithKey). Benutzt von
// app-recall-test.mjs und app-recall-kill-test.mjs.
import fs from 'node:fs'; import path from 'node:path'; import crypto from 'node:crypto';
import { dir, call, t, mail, send } from './app-send-kit.mjs';

export const DAY = 86400e3;
export const bytes = crypto.randomBytes(3e5).toString('base64');
export const files = [{ filename: 'plan.pdf', contentType: 'application/pdf', contentBase64: bytes }, { filename: 'b.png', contentType: 'image/png', contentBase64: 'iVBORw0KGgo=', cid: 'bild@ich' }];
export const queue = (user = 'kevin') => path.join(dir, 'users', `${user}-${crypto.createHash('sha256').update(user).digest('hex').slice(0, 8)}`, 'scheduled');
export const kept = (user) => fs.readdirSync(queue(user)).filter((n) => n.endsWith('.recalled'));
export const del = async (url, cookie = call.cookie()) => {
  const r = await fetch(t.app.base + url, { method: 'DELETE', headers: { cookie } });
  return { status: r.status, body: await r.json() };
};
export const recall = (id, key, cookie) => del(`/api/scheduled/${id}?key=${key}`, cookie);
export const confirm = (id, key, cookie) => del(`/api/scheduled/${id}/recalled?key=${key}`, cookie);
export const plan = async (subject, more = {}) => { const m = mail(subject, { sendAt: Date.now() + DAY, attachments: files, ...more }); const r = await send(m); return { m, id: r.scheduled.id }; };
export const whole = (r, subject) => r.status === 200 && r.body.ok && r.body.payload.subject === subject && r.body.payload.attachments.length === 2
  && r.body.payload.attachments[0].contentBase64 === bytes && r.body.payload.attachments[1].cid === 'bild@ich' && !('draftClaim' in r.body.payload);
