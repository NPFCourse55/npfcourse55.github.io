// NPF Course 55: sends phone notifications. GitHub runs this every 15 minutes (see .github/workflows/notify.yml).
// To everyone: birthday wishes and remembrance days (from 7 am Lagos time), new notices, new appeals,
//              and messages excos type in the app (Exco menu > Phone notifications).
// To one member: a reminder 2 days before an appeal closes (if they have not paid), and "payment confirmed".
// To excos: new payment claims, support requests, registrations and exco requests; monthly backup reminder.
// Secrets come from GitHub (Settings > Secrets and variables > Actions); none are stored in this file.

const VAPID_PUBLIC = 'BESe7-LXpUa0rRu-raGGxGNAIMpg6pwhghEncZtJ6wmaAmpJ1t-Ol3l3xyI3dXg93Rsk_KCN5gBvyjEhgsnAnnI';
const MAX_PER_RUN = 12;            // most notifications to everyone in one run (personal ones are not limited)
const RECENT_DAYS = 3;             // items dated within this many days count as new
const REMIND_DAYS = 2;             // remind unpaid members this many days before an appeal closes

function lagos(now) {              // Lagos is UTC+1 all year
  const d = new Date(now.getTime() + 3600 * 1000);
  const ymd = d.toISOString().slice(0, 10);
  return { ymd, md: ymd.slice(5), ym: ymd.slice(0, 7), day: d.getUTCDate(), year: Number(ymd.slice(0, 4)), hour: d.getUTCHours() };
}
const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const who = m => [m.rank, m.name].filter(Boolean).join(' ').trim() || 'a course mate';
const naira = n => '₦' + Math.round(Number(n) || 0).toLocaleString('en-NG');
const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase() && String(a || '').trim() !== '';
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);

async function run({ db, send, now = new Date(), log = console.log }) {
  const t = lagos(now);
  const stateRef = db.doc('pushstate/main');
  const stateSnap = await stateRef.get();
  const state = stateSnap.exists ? stateSnap.data() : {};
  const seen = Object.assign({}, state.seen || {});      // id -> date first seen
  const paidSeen = Object.assign({}, state.paidSeen || {});  // appeal id -> member ids already confirmed
  const reminded = Object.assign({}, state.reminded || {});  // appeal id -> date reminded
  const first = !state.init;
  const out = [];                                        // {to:'all'|'excos'|{mid}, title, body, tag, url, qid}
  const since = addDays(t.ymd, -RECENT_DAYS);
  const sinceIso = since + 'T00:00:00.000Z';
  const fresh = k => { if (seen[k]) return false; seen[k] = t.ymd; return !first; };

  // 1. Messages typed by excos.
  const q = await db.collection('pushqueue').get();
  q.docs.map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)))
    .forEach(m => out.push({ to: 'all', title: clip(m.title, 60), body: clip(m.body, 200), tag: 'msg-' + m.id, qid: m.id }));

  // 2. New notices.
  const notices = await db.collection('notices').where('posted', '>=', since).get();
  for (const d of notices.docs) {
    if (!fresh('n:' + d.id)) continue;
    const n = d.data();
    out.push({ to: 'all', title: clip((n.type && n.type !== 'Other' ? n.type + ': ' : 'Notice: ') + n.title, 60),
               body: clip(n.body || [n.eventDate, n.venue].filter(Boolean).join(' · ') || 'Open the app to read it.', 200),
               tag: 'n:' + d.id, url: './#notices' });
  }

  // 3. Appeals: new ones, payments confirmed by an exco.
  const appealSnap = await db.collection('appeals').get();
  const appeals = appealSnap.docs.map(d => ({ id: d.id, ...d.data() }));
  const open = appeals.filter(a => a.status !== 'closed');
  for (const a of open) {
    if (String(a.opened || '') >= since && fresh('a:' + a.id))
      out.push({ to: 'all', title: clip('New appeal: ' + a.title, 60),
                 body: clip([a.beneficiary ? 'For ' + a.beneficiary + '.' : '', a.perMember ? 'Suggested ' + naira(a.perMember) + '.' : '',
                             'Open the app to contribute.'].filter(Boolean).join(' '), 200),
                 tag: 'a:' + a.id, url: './#contributions' });
    const paid = a.paid || {};
    const before = paidSeen[a.id];
    if (before && !first) {
      const had = new Set(before);
      for (const mid of Object.keys(paid)) if (!had.has(mid))
        out.push({ to: { mid }, title: 'Payment confirmed', tag: 'paid-' + a.id,
                   body: clip(naira(paid[mid] && paid[mid].a) + ' for ' + a.title + ' has been confirmed. Thank you for your support.', 200), url: './#contributions' });
    }
    paidSeen[a.id] = Object.keys(paid);
  }
  for (const id of Object.keys(paidSeen)) if (!open.some(a => a.id === id)) delete paidSeen[id];

  // 4. Alerts for excos: new claims, support requests, registrations, exco requests.
  const counts = { claims: 0, support: 0, apps: 0, requests: 0 };
  const claims = await db.collection('claims').where('at', '>=', sinceIso).get();
  for (const d of claims.docs) {
    const c = d.data(); if (c.rejected) continue;
    const a = appeals.find(x => x.id === c.appeal); if (a && (a.paid || {})[c.mid]) continue;
    if (fresh('c:' + d.id + ':' + c.at)) counts.claims++;
  }
  for (const [col, key] of [['support', 'support'], ['applications', 'apps'], ['requests', 'requests']]) {
    const s = await db.collection(col).where('at', '>=', sinceIso).get();
    for (const d of s.docs) if (fresh(col.slice(0, 2) + ':' + d.id)) counts[key]++;
  }
  const parts = [counts.claims && plural(counts.claims, 'payment claim to confirm', 'payment claims to confirm'),
                 counts.support && plural(counts.support, 'support request', 'support requests'),
                 counts.apps && plural(counts.apps, 'new member registration', 'new member registrations'),
                 counts.requests && plural(counts.requests, 'exco account request', 'exco account requests')].filter(Boolean);
  if (parts.length) out.push({ to: 'excos', title: 'Excos: new items waiting', body: clip(parts.join(', ') + '. Open the app to review.', 200), tag: 'exco-' + t.ymd });

  // 5. Once a day from 7 am: birthdays, remembrance days, payment reminders; monthly backup reminder.
  let daily = false;
  if (t.hour >= 7 && state.daily !== t.ymd) {
    daily = true;
    const pub = await db.doc('public/members').get();
    const all = (pub.exists && pub.data().m) || {};
    const members = Object.entries(all).map(([id, m]) => ({ id, ...m }));
    for (const m of members) {
      if (m.status !== 'deceased' && m.bday === t.md)
        out.push({ to: 'all', title: '🎂 Happy birthday, ' + clip(who(m), 40) + '!',
                   body: 'The Course 55 family wishes you long life, good health and many more years of success.', tag: 'bday-' + t.ymd + '-' + m.id });
      if (m.status === 'deceased' && m.dod && String(m.dod).slice(5) === t.md) {
        const yrs = t.year - Number(String(m.dod).slice(0, 4));
        if (yrs > 0) out.push({ to: 'all', title: '🕯️ In loving memory', tag: 'rem-' + t.ymd + '-' + m.id,
                                body: clip('Today we remember ' + who(m) + ', who passed ' + yrs + (yrs === 1 ? ' year' : ' years') + ' ago. May they rest in peace.', 200) });
      }
    }
    const remindDate = addDays(t.ymd, REMIND_DAYS);
    for (const a of open) {
      if (a.deadline !== remindDate || reminded[a.id]) continue;
      reminded[a.id] = t.ymd;
      const c = await db.collection('claims').where('appeal', '==', a.id).get();
      const claimed = new Set(c.docs.map(d => d.data()).filter(x => !x.rejected).map(x => x.mid));
      for (const m of members) {
        if (m.status === 'deceased' || (a.paid || {})[m.id] || claimed.has(m.id) || same(a.beneficiary, m.name)) continue;
        out.push({ to: { mid: m.id }, title: clip('Reminder: ' + a.title, 60), tag: 'remind-' + a.id,
                   body: clip(a.title + ' closes in ' + REMIND_DAYS + ' days. ' + (a.perMember ? 'Suggested ' + naira(a.perMember) + '. ' : '') + 'Tap to contribute or tell the excos you have paid.', 200), url: './#contributions' });
      }
    }
    for (const id of Object.keys(reminded)) if (reminded[id] < addDays(t.ymd, -60)) delete reminded[id];
  }
  let backup = state.backup || '';
  if (t.day === 1 && t.hour >= 9 && backup !== t.ym) {
    backup = t.ym;
    out.push({ to: 'excos', title: 'Monthly backup', tag: 'backup-' + t.ym,
               body: 'It is the 1st of the month. Please open Exco menu, then Download records, and save all three files.' });
  }

  // 6. Send.
  const everyone = out.filter(m => m.to === 'all');
  const toSend = [...everyone.slice(0, MAX_PER_RUN), ...out.filter(m => m.to !== 'all')];
  let subs = null, sent = 0, removed = 0;
  if (toSend.length) {
    const s = await db.collection('pushsubs').get();
    subs = s.docs.map(d => ({ id: d.id, ...d.data() }));
    const gone = new Set();
    for (const msg of toSend) {
      const targets = msg.to === 'all' ? subs : msg.to === 'excos' ? subs.filter(x => x.ex) : subs.filter(x => x.mid === msg.to.mid);
      const { qid, to, ...payload } = msg;
      for (const sub of targets) {
        if (gone.has(sub.id)) continue;
        try { await send({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, JSON.stringify(payload)); sent++; }
        catch (e) {
          const code = e && e.statusCode;
          if (code === 404 || code === 410) { gone.add(sub.id); await db.doc('pushsubs/' + sub.id).delete(); removed++; }
          else log('Send failed (' + (code || 'error') + ') for one phone');
        }
      }
    }
    subs = subs.filter(x => !gone.has(x.id));
  }
  for (const m of toSend) if (m.qid) await db.doc('pushqueue/' + m.qid).delete();   // unsent exco messages wait for the next run

  // 7. Remember what was sent. Forget items seen more than 10 days ago.
  const keepFrom = addDays(t.ymd, -10);
  for (const k of Object.keys(seen)) if (seen[k] < keepFrom) delete seen[k];
  await stateRef.set({ init: true, seen, paidSeen, reminded, backup, daily: daily ? t.ymd : (state.daily || ''), lastRun: now.toISOString() });
  const meta = { lastRun: now.toISOString() };
  if (subs) meta.subs = subs.length;
  else { const c = await db.collection('pushsubs').count().get().catch(() => null); if (c) meta.subs = c.data().count; }
  await db.doc('meta/push').set(meta, { merge: true });
  const held = everyone.length - Math.min(everyone.length, MAX_PER_RUN);
  log(`Done: ${toSend.length} notification(s), ${sent} deliveries, ${removed} old phone(s) removed${held ? ', ' + held + ' held for the next run' : ''}.`);
  return { messages: toSend, sent, removed, held: everyone.slice(MAX_PER_RUN) };
}

async function main() {
  const admin = require('firebase-admin');
  const webpush = require('web-push');
  if (!process.env.FIREBASE_SERVICE_ACCOUNT || !process.env.VAPID_PRIVATE_KEY) {
    console.log('Secrets FIREBASE_SERVICE_ACCOUNT and VAPID_PRIVATE_KEY are not set yet. Nothing sent.');
    return;
  }
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  webpush.setVapidDetails('mailto:npfcourse55@gmail.com', VAPID_PUBLIC, process.env.VAPID_PRIVATE_KEY.trim());
  await run({ db: admin.firestore(), send: (sub, payload) => webpush.sendNotification(sub, payload, { TTL: 86400 }) });
}

module.exports = { run, lagos };
if (require.main === module) main().catch(e => { console.error('Notification job failed:', e && e.message); process.exit(1); });
