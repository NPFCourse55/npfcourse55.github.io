// NPF Course 55: sends phone notifications. GitHub runs this every 15 minutes (see .github/workflows/notify.yml).
// It sends: birthday wishes and remembrance days (once a day, from 7 am Lagos time), new notices,
// new appeals, and messages that excos type in the app (Exco menu > Phone notifications).
// Secrets come from GitHub (Settings > Secrets and variables > Actions); none are stored in this file.

const VAPID_PUBLIC = 'BESe7-LXpUa0rRu-raGGxGNAIMpg6pwhghEncZtJ6wmaAmpJ1t-Ol3l3xyI3dXg93Rsk_KCN5gBvyjEhgsnAnnI';
const MAX_PER_RUN = 12;            // never send more than this many notifications in one run
const RECENT_DAYS = 3;             // notices and appeals dated within this many days count as new

function lagos(now) {              // Lagos is UTC+1 all year
  const d = new Date(now.getTime() + 3600 * 1000);
  const ymd = d.toISOString().slice(0, 10);
  return { ymd, md: ymd.slice(5), year: Number(ymd.slice(0, 4)), hour: d.getUTCHours() };
}
const daysAgo = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') - n * 86400000).toISOString().slice(0, 10);
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const who = m => [m.rank, m.name].filter(Boolean).join(' ').trim() || 'a course mate';
const naira = n => '₦' + Math.round(Number(n) || 0).toLocaleString('en-NG');

async function run({ db, send, now = new Date(), log = console.log }) {
  const t = lagos(now);
  const stateRef = db.doc('pushstate/main');
  const stateSnap = await stateRef.get();
  const state = stateSnap.exists ? stateSnap.data() : {};
  const seen = Object.assign({}, state.seen || {});      // id -> date first seen
  const first = !state.init;
  const out = [];

  // 1. Messages typed by excos.
  const q = await db.collection('pushqueue').get();
  q.docs.map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)))
    .forEach(m => { out.push({ title: clip(m.title, 60), body: clip(m.body, 200), tag: 'msg-' + m.id, qid: m.id }); });

  // 2. New notices and appeals (only recent ones, so old records are never re-sent).
  const since = daysAgo(t.ymd, RECENT_DAYS);
  const notices = await db.collection('notices').where('posted', '>=', since).get();
  for (const d of notices.docs) {
    const k = 'n:' + d.id; if (seen[k]) continue; seen[k] = t.ymd;
    if (first) continue;
    const n = d.data();
    out.push({ title: clip((n.type && n.type !== 'Other' ? n.type + ': ' : 'Notice: ') + n.title, 60),
               body: clip(n.body || [n.eventDate, n.venue].filter(Boolean).join(' · ') || 'Open the app to read it.', 200),
               tag: k, url: './#notices' });
  }
  const appeals = await db.collection('appeals').where('opened', '>=', since).get();
  for (const d of appeals.docs) {
    const a = d.data(); if (a.status === 'closed') continue;
    const k = 'a:' + d.id; if (seen[k]) continue; seen[k] = t.ymd;
    if (first) continue;
    out.push({ title: clip('New appeal: ' + a.title, 60),
               body: clip([a.beneficiary ? 'For ' + a.beneficiary + '.' : '', a.perMember ? 'Suggested ' + naira(a.perMember) + '.' : '',
                           'Open the app to contribute.'].filter(Boolean).join(' '), 200),
               tag: k, url: './#contributions' });
  }

  // 3. Birthdays and remembrance days, once a day from 7 am.
  let daily = false;
  if (t.hour >= 7 && state.daily !== t.ymd) {
    daily = true;
    const pub = await db.doc('public/members').get();
    const members = Object.values((pub.exists && pub.data().m) || {});
    for (const m of members) {
      if (m.status !== 'deceased' && m.bday === t.md)
        out.push({ title: '🎂 Happy birthday, ' + clip(who(m), 40) + '!',
                   body: 'The Course 55 family wishes you long life, good health and many more years of success.', tag: 'bday-' + t.ymd + '-' + clip(m.name, 30) });
      if (m.status === 'deceased' && m.dod && String(m.dod).slice(5) === t.md) {
        const yrs = t.year - Number(String(m.dod).slice(0, 4));
        if (yrs > 0) out.push({ title: '🕯️ In loving memory', tag: 'rem-' + t.ymd + '-' + clip(m.name, 30),
                                body: clip('Today we remember ' + who(m) + ', who passed ' + yrs + (yrs === 1 ? ' year' : ' years') + ' ago. May they rest in peace.', 200) });
      }
    }
  }

  // 4. Send.
  const toSend = out.slice(0, MAX_PER_RUN);
  let subs = [];
  let sent = 0, removed = 0;
  if (toSend.length) {
    const s = await db.collection('pushsubs').get();
    subs = s.docs.map(d => ({ id: d.id, ...d.data() }));
    const gone = new Set();
    for (const msg of toSend) {
      for (const sub of subs) {
        if (gone.has(sub.id)) continue;
        try { const { qid, ...payload } = msg; await send({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, JSON.stringify(payload)); sent++; }
        catch (e) {
          const code = e && e.statusCode;
          if (code === 404 || code === 410) { gone.add(sub.id); await db.doc('pushsubs/' + sub.id).delete(); removed++; }
          else log('Send failed (' + (code || 'error') + ') for one phone');
        }
      }
    }
    subs = subs.filter(x => !gone.has(x.id));
  } else {
    const s = await db.collection('pushsubs').count().get().catch(() => null);
    subs = { length: s ? s.data().count : null };
  }
  for (const m of toSend) if (m.qid) await db.doc('pushqueue/' + m.qid).delete();   // unsent exco messages wait for the next run

  // 5. Remember what was sent. Forget notices/appeals seen more than 10 days ago.
  const keepFrom = daysAgo(t.ymd, 10);
  for (const k of Object.keys(seen)) if (seen[k] < keepFrom) delete seen[k];
  await stateRef.set({ init: true, seen, daily: daily ? t.ymd : (state.daily || ''), lastRun: now.toISOString() });
  const meta = { lastRun: now.toISOString() };
  if (subs.length !== null && subs.length !== undefined) meta.subs = subs.length;
  await db.doc('meta/push').set(meta, { merge: true });
  log(`Done: ${toSend.length} notification(s), ${sent} deliveries, ${removed} old phone(s) removed${out.length > toSend.length ? ', ' + (out.length - toSend.length) + ' held for the next run' : ''}.`);
  return { messages: toSend, sent, removed, held: out.slice(MAX_PER_RUN) };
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
