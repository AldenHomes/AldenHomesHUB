/* ============================================================
   Alden Homes Hub — server side

   Three pieces live here:

   1. subPortal      — what a subcontractor's personal link talks to. The link carries
                       a private code; this checks the code and only ever returns, or
                       changes, that one sub's own tasks. Subs never touch the database.

   2. onScheduleSend — when the office presses "Send to subs" on a house, every sub on
                       that house is emailed their jobs straight away.

   3. dailyFollowUp  — each morning: emails subs whose dates changed, asks anyone newly
                       added to a house, and reminds a sub only if they still haven't
                       answered three weeks after they were asked. Also tells the office about any job
                       a sub has left unanswered for three weeks.

   The database security rules stay staff-only. Everything a sub can do goes
   through the checks in this file.
   ============================================================ */
const { onRequest } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onDocumentWritten, onDocumentCreated, onDocumentUpdated } = require('firebase-functions/v2/firestore');
const { defineSecret, defineString } = require('firebase-functions/params');
const logger = require('firebase-functions/logger');
const admin = require('firebase-admin');
const crypto = require('crypto');

const BUCKET = 'alden-homes-hub.firebasestorage.app';
admin.initializeApp({ storageBucket: BUCKET });
const db = admin.firestore();

// A link to a stored file that works without signing in — the same kind the hub's own
// pages get when staff upload something. The token in it is what makes it unguessable.
function fileUrl(path, token){
  return `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
}
// What a sub sees about one file on a house.
function fileForSub(id, f){
  // Photos are tagged with who added them. Staff show simply as "Alden Homes" to subs —
  // the office sees the individual's name, but it isn't handed out to vendors.
  const by = f.by && f.by.type === 'sub' ? (f.by.name || 'Subcontractor') : 'Alden Homes';
  return { id, kind: f.kind || 'photo', name: f.name || '', url: f.url || '', caption: f.caption || '', folder: f.folder || '', taskId: f.taskId || '', taskTitle: f.taskTitle || '', by, at: f.uploadedAt || '' };
}
// A sub may only open a house the office has sent out AND where they have at least one task.
async function houseForSub(houseId, subId){
  if(typeof houseId !== 'string' || !houseId) return null;
  const doc = await db.collection('build-schedules').doc(houseId).get();
  if(!doc.exists) return null;
  const sched = doc.data();
  if(!sched.sentAt || !(sched.tasks || []).some(t=>(t.subIds || []).includes(subId))) return null;
  return sched;
}

const PORTAL_URL = 'https://aldenhomes.github.io/AldenHomesHUB/sub.html';
const TIME_ZONE = 'America/New_York';
// Only the hub itself (and a local preview while developing) may call the portal from a browser.
const ALLOWED_ORIGINS = ['https://aldenhomes.github.io', /^http:\/\/localhost(:\d+)?$/];

// Reminders: a sub who hasn't answered is only reminded once this many days have gone by since
// they were last asked (and again after the same wait). Set on Admin Settings (settings/notifications).
const DEFAULT_REMIND_AFTER_DAYS = 21;
// A line added to every schedule email to subs, until the office clears it on Admin Settings.
const DEFAULT_EMAIL_NOTE = 'Please note: we are in a testing phase with this new system, so these jobs are currently still running in BuilderTrend as well.';

// The Gmail account the emails go out from. Its app password is stored as a secret
// (never in this file): firebase functions:secrets:set GMAIL_APP_PASSWORD
const MAIL_USER = defineString('MAIL_USER', { default: 'aldenhomesserver@gmail.com' });
const MAIL_NAME = defineString('MAIL_NAME', { default: 'Alden Homes Scheduling' });
// Where a sub's reply should land, if not the sending mailbox (e.g. the office address).
const MAIL_REPLY_TO = defineString('MAIL_REPLY_TO', { default: '' });
// Emailing is switched on with ENABLE_EMAIL=1 in functions/.env, once that secret exists.
// Until then only the sub portal is deployed, so it can go live without waiting on the mailbox.
const EMAIL_ON = process.env.ENABLE_EMAIL === '1';
const GMAIL_APP_PASSWORD = EMAIL_ON ? defineSecret('GMAIL_APP_PASSWORD') : null;

/* ---------- small helpers ---------- */
function todayIso(){
  // en-CA formats as YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE }).format(new Date());
}
function addDaysIso(iso, n){
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
function daysBetween(fromIso, toIso){
  const ms = iso=>{ const [y, m, d] = iso.split('-').map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((ms(toIso) - ms(fromIso)) / 86400000);
}
function newToken(){ return crypto.randomBytes(24).toString('base64url'); }
function niceDate(iso){
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
}
function esc(s){
  return String(s == null ? '' : s).replace(/[&<>"']/g, c=>({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function houseName(sched){
  return [sched.community, sched.lot ? 'Lot ' + sched.lot : '', sched.client].filter(Boolean).join(' · ');
}

// Look up which sub a personal-link code belongs to. Returns null for anything that isn't a real code.
async function subForToken(token){
  if(typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
  const snap = await db.collection('subs').where('linkToken', '==', token).limit(1).get();
  if(snap.empty) return null;
  return { id: snap.docs[0].id, ...snap.docs[0].data() };
}

// What a sub is allowed to see about one of their tasks. Deliberately leaves out the
// customer's phone and email, other subs, and anything about money.
function taskForSub(houseId, sched, t, subId){
  return {
    houseId,
    taskId: t.id,
    title: t.title || '',
    phase: t.phase || '',
    start: t.start || '',
    end: t.end || '',
    days: t.duration || 1,
    notes: t.notes || '',
    answer: (t.confirm && t.confirm[subId]) || 'pending',
    declineNote: (t.confirmNote && t.confirmNote[subId]) || '',
    done: !!t.done,
    house: {
      community: sched.community || '',
      lot: sched.lot || '',
      client: sched.client || '',
      address: sched.address || '',
    },
  };
}

/* ============================================================
   Telling the office about something a sub did
   (declined a job, sent a note, or has left a job unanswered for weeks).

   It is saved as a note on the home, "mentioning" every staff login that has
   switched that kind of notice on (Admin Settings → My notifications, kept in
   settings/staff-notify as { uid: { kind: true } } — they are off until someone turns
   them on). From there it behaves like any
   other note that mentions someone: it shows on their bell and is emailed to them.
   A sub approving a job tells nobody — the office only hears about problems.
   ============================================================ */
const WAITING_DAYS = 21; // how long a job can sit unanswered before the office is told
function whenText(t){
  return t.start === t.end ? niceDate(t.start) : `${niceDate(t.start)} – ${niceDate(t.end)}`;
}
function cleanText(s, max){
  return typeof s === 'string' ? s.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, max) : '';
}
async function notifyBuyerSeen(uid, text, link, houseLabel){
  if(!uid) return;
  const prefs = await db.collection('settings').doc('staff-notify').get();
  const mine = prefs.exists ? (prefs.data()[uid] || {}) : {};
  if(mine.buyerSeen === false) return;
  await db.collection('notes').add({ houseId: '', houseLabel: houseLabel || '', text, link, kind: 'buyerSeen', mentions: [uid],
    by: { uid: '', name: 'The buyer' }, at: new Date().toISOString(), readBy: {} });
}
async function staffWanting(kind){
  const [list, prefsDoc] = await Promise.all([
    admin.auth().listUsers(1000),
    db.collection('settings').doc('staff-notify').get(),
  ]);
  const prefs = prefsDoc.exists ? prefsDoc.data() : {};
  return list.users
    .filter(u=>u.email && !u.disabled && prefs[u.uid] && prefs[u.uid][kind] === true)
    .map(u=>u.uid);
}
async function notifyStaff(kind, { houseId, sched, taskId, by, text, photos }){
  const mentions = await staffWanting(kind);
  // saved even if nobody has switched this kind on, so it's still on the home's notes
  await db.collection('notes').add({
    houseId, houseLabel: houseName(sched), text, by, mentions, kind, taskId: taskId || '',
    ...(photos && photos.length ? { photos } : {}),
    at: new Date().toISOString(), readBy: {},
  });
}

/* ============================================================
   subPortal — the subcontractor's personal link
   ============================================================ */
exports.subPortal = onRequest({ cors: ALLOWED_ORIGINS, maxInstances: 10 }, async (req, res)=>{
  if(req.method !== 'POST'){ res.status(405).json({ error: 'method' }); return; }
  const body = req.body || {};
  try{
    const sub = await subForToken(body.token);
    if(!sub){ res.status(403).json({ error: 'bad-link' }); return; }

    if(body.action === 'load'){
      const today = todayIso();
      const snap = await db.collection('build-schedules').get();
      const tasks = [], others = [];
      snap.forEach(doc=>{
        const sched = doc.data();
        if(!sched.sentAt) return; // the office hasn't sent this house out yet — it's still a draft
        const before = tasks.length;
        (sched.tasks || []).forEach(t=>{
          if(!t.id || !t.start || !(t.subIds || []).includes(sub.id)) return;
          // keep the list short: open work, plus anything finished in the last week
          if(t.done ? (t.doneAt || '').slice(0, 10) < addDaysIso(today, -7) : t.end < addDaysIso(today, -30)) return;
          tasks.push(taskForSub(doc.id, sched, t, sub.id));
        });
        // The rest of the schedule on houses where they have work, for their calendar — so they can
        // see what comes before and after them. Just the job and its dates: never who is doing it.
        if(tasks.length > before) (sched.tasks || []).forEach(t=>{
          if(!t.id || !t.start || !t.end || (t.subIds || []).includes(sub.id) || t.end < addDaysIso(today, -45)) return;
          others.push({ houseId: doc.id, title: t.title || '', phase: t.phase || '', start: t.start, end: t.end, done: !!t.done });
        });
      });
      tasks.sort((a, b)=>a.start.localeCompare(b.start));
      res.json({ sub: { name: sub.name || '', notify: sub.notify === 'text' ? 'text' : 'email', hasPhone: !!sub.phone, hasEmail: !!sub.email }, today, tasks, others });
      return;
    }

    if(body.action === 'respond' || body.action === 'done'){
      const answer = body.answer;
      if(body.action === 'respond' && !['confirmed', 'declined'].includes(answer)){ res.status(400).json({ error: 'answer' }); return; }
      if(typeof body.houseId !== 'string' || typeof body.taskId !== 'string' || !body.houseId || !body.taskId){ res.status(400).json({ error: 'task' }); return; }
      const ref = db.collection('build-schedules').doc(body.houseId);
      const result = await db.runTransaction(async tx=>{
        const doc = await tx.get(ref);
        if(!doc.exists) return null;
        const sched = doc.data();
        const tasks = sched.tasks || [];
        const t = tasks.find(x=>x.id === body.taskId);
        // the task has to exist AND be assigned to the sub this link belongs to
        if(!t || !(t.subIds || []).includes(sub.id)) return null;
        const now = new Date().toISOString();
        let declined = null;
        if(body.action === 'respond'){
          const was = (t.confirm && t.confirm[sub.id]) || 'pending';
          t.confirm = { ...(t.confirm || {}), [sub.id]: answer };
          t.confirmAt = { ...(t.confirmAt || {}), [sub.id]: now };
          // a decline can carry a reason; approving clears any earlier one
          const notes = { ...(t.confirmNote || {}) };
          const reason = answer === 'declined' ? cleanText(body.note, 500) : '';
          if(reason) notes[sub.id] = reason; else delete notes[sub.id];
          t.confirmNote = notes;
          if(answer === 'declined' && was !== 'declined') declined = { sched, title: t.title || 'a job', when: whenText(t), reason };
        } else {
          t.done = body.done !== false;
          t.doneAt = t.done ? now : '';
          t.doneBy = t.done ? sub.id : '';
        }
        tx.update(ref, { tasks, updatedAt: now });
        return { task: taskForSub(doc.id, sched, t, sub.id), declined };
      });
      if(!result){ res.status(404).json({ error: 'not-yours' }); return; }
      // The office hears about a decline (with the reason, if one was given) — never about an approval.
      if(result.declined){
        const d = result.declined;
        try{
          await notifyStaff('subDeclined', {
            houseId: body.houseId, sched: d.sched, taskId: body.taskId,
            by: { type: 'sub', id: sub.id, name: sub.name || 'A subcontractor' },
            text: `Declined: ${d.title} — ${d.when}` + (d.reason ? `\n“${d.reason}”` : ''),
          });
        } catch(err){ logger.error('Could not tell the office about a decline', err); }
      }
      res.json({ task: result.task });
      return;
    }

    // A note to the office about one of their jobs — a question, or asking to slide the dates.
    // It can carry photos they've just added to that job ("can you look at this?").
    if(body.action === 'note'){
      const typed = cleanText(body.text, 1000);
      const fileIds = (Array.isArray(body.fileIds) ? body.fileIds : []).filter(id=>typeof id === 'string' && id).slice(0, 6);
      if(!typed && !fileIds.length){ res.status(400).json({ error: 'text' }); return; }
      const sched = await houseForSub(body.houseId, sub.id);
      const t = sched && (sched.tasks || []).find(x=>x.id === body.taskId && (x.subIds || []).includes(sub.id));
      if(!t){ res.status(404).json({ error: 'not-yours' }); return; }
      // only photos this sub added to this house count — a made-up id is simply ignored
      const photos = [];
      for(const id of fileIds){
        const f = await db.collection('house-files').doc(id).get();
        const d = f.exists ? f.data() : null;
        if(d && d.kind === 'photo' && d.houseId === body.houseId && d.by && d.by.type === 'sub' && d.by.id === sub.id && d.url) photos.push(d.url);
      }
      const text = typed || `Sent ${photos.length === 1 ? 'a photo' : photos.length + ' photos'} for you to look at.`;
      // every note emails the office, so one link can't send more than a handful an hour
      const hourAgo = new Date(Date.now() - 3600000).toISOString();
      const recent = (Array.isArray(sub.noteLog) ? sub.noteLog : []).filter(at=>at > hourAgo);
      if(recent.length >= 10){ res.status(429).json({ error: 'slow-down' }); return; }
      await db.collection('subs').doc(sub.id).update({ noteLog: [...recent, new Date().toISOString()] });
      await notifyStaff('subNote', {
        houseId: body.houseId, sched, taskId: t.id,
        by: { type: 'sub', id: sub.id, name: sub.name || 'A subcontractor' },
        text: `About ${t.title || 'a job'} — ${whenText(t)}:\n${text}`,
        photos,
      });
      res.json({ ok: true });
      return;
    }

    // One house: its address, this sub's jobs there, and the plans and photos the office has shared.
    if(body.action === 'house'){
      const sched = await houseForSub(body.houseId, sub.id);
      if(!sched){ res.status(404).json({ error: 'not-yours' }); return; }
      const filesSnap = await db.collection('house-files').where('houseId', '==', body.houseId).get();
      const files = [], folders = [];
      filesSnap.forEach(d=>{
        const f = d.data();
        if(f.kind === 'folder'){ if(f.name) folders.push(f.name); }
        else files.push(fileForSub(d.id, f));
      });
      files.sort((a, b)=>(b.at || '').localeCompare(a.at || '')); // newest first
      folders.sort((a, b)=>a.localeCompare(b, 'en', { sensitivity: 'base' }));
      // Extra work on this house that the buyer has approved and that's assigned to this sub.
      // Only approved ones, only their own items, and never the price the buyer is paying.
      const coSnap = await db.collection('change-orders').where('houseId', '==', body.houseId).get();
      const changeOrders = [];
      coSnap.forEach(d=>{
        const c = d.data();
        if(c.status !== 'approved') return;
        const mine = (c.items || []).filter(i=>i.subId === sub.id).map(i=>i.desc || '');
        if(mine.length) changeOrders.push({ id: d.id, number: c.number || 0, title: c.title || '', items: mine, approvedAt: (c.decision && c.decision.at) || '' });
      });
      changeOrders.sort((a, b)=>(b.number || 0) - (a.number || 0));
      res.json({
        folders,
        changeOrders,
        house: { community: sched.community || '', lot: sched.lot || '', client: sched.client || '', address: sched.address || '', model: sched.model || '' },
        tasks: (sched.tasks || []).filter(t=>t.id && t.start && (t.subIds || []).includes(sub.id)).map(t=>taskForSub(body.houseId, sched, t, sub.id)),
        files,
      });
      return;
    }

    // A photo taken on site. The sub's phone shrinks it first, so it arrives as a small JPEG.
    if(body.action === 'addPhoto'){
      const sched = await houseForSub(body.houseId, sub.id);
      if(!sched){ res.status(404).json({ error: 'not-yours' }); return; }
      const m = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/.exec(typeof body.dataUrl === 'string' ? body.dataUrl : '');
      if(!m){ res.status(400).json({ error: 'image' }); return; }
      const bytes = Buffer.from(m[2], 'base64');
      if(bytes.length < 100 || bytes.length > 6 * 1024 * 1024){ res.status(400).json({ error: 'size' }); return; }
      const ext = m[1] === 'png' ? 'png' : 'jpg';
      const ref = db.collection('house-files').doc();
      const path = `houses/${body.houseId}/photos/${ref.id}.${ext}`;
      const token = crypto.randomUUID();
      await admin.storage().bucket().file(path).save(bytes, {
        resumable: false,
        metadata: { contentType: `image/${m[1]}`, metadata: { firebaseStorageDownloadTokens: token } },
      });
      // which of their jobs it goes with, if they picked one that really is theirs
      const task = (sched.tasks || []).find(t=>t.id === body.taskId && (t.subIds || []).includes(sub.id));
      // it can go into a folder the office has set up on this house — but subs can't invent folders
      let folder = '';
      if(typeof body.folder === 'string' && body.folder){
        const match = await db.collection('house-files').where('houseId', '==', body.houseId).where('kind', '==', 'folder').where('name', '==', body.folder).limit(1).get();
        if(!match.empty) folder = body.folder;
      }
      const file = {
        folder,
        houseId: body.houseId, kind: 'photo', name: `${ref.id}.${ext}`, path, url: fileUrl(path, token),
        contentType: `image/${m[1]}`, size: bytes.length,
        caption: typeof body.caption === 'string' ? body.caption.slice(0, 200) : '',
        taskId: task ? task.id : '', taskTitle: task ? (task.title || '') : '', phase: task ? (task.phase || '') : '',
        by: { type: 'sub', id: sub.id, name: sub.name || '' },
        uploadedAt: new Date().toISOString(),
      };
      await ref.set(file);
      res.json({ file: fileForSub(ref.id, file) });
      return;
    }

    if(body.action === 'setNotify'){
      if(!['email', 'text'].includes(body.notify)){ res.status(400).json({ error: 'notify' }); return; }
      await db.collection('subs').doc(sub.id).update({ notify: body.notify });
      res.json({ notify: body.notify });
      return;
    }

    res.status(400).json({ error: 'action' });
  } catch(err){
    logger.error('subPortal failed', err);
    res.status(500).json({ error: 'server' });
  }
});

/* ============================================================
   homePortal — the home buyer's page

   No login: each home has its own private link (…/home.html?k=CODE), the same idea as
   the subcontractor links. The office copies it from the home's page in the hub and
   sends it to the buyer. The codes live in one record, settings/home-links, as
   { jobId: code }, so the office can replace a home's link at any time.

   A buyer only ever gets their own home: progress, key dates, photos and plans. No
   subcontractor names, no costs.
   ============================================================ */
// Task names are written in trade shorthand. Tidy them a little for a home buyer.
function plainTitle(title){
  const fix = { RI: 'rough-in', DW: 'drywall', HVAC: 'HVAC', UGI: 'UGI' };
  const words = String(title || '').trim().split(/\s+/).map((w, i)=>{
    const bare = w.replace(/[^A-Za-z]/g, '').toUpperCase();
    if(fix[bare]) return w.replace(/[A-Za-z]+/, fix[bare]);
    const lower = w === w.toUpperCase() ? w.toLowerCase() : w;
    return i === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
  });
  return words.join(' ');
}

exports.homePortal = onRequest({ cors: ALLOWED_ORIGINS, maxInstances: 10 }, async (req, res)=>{
  if(req.method !== 'POST'){ res.status(405).json({ error: 'method' }); return; }
  const body = req.body || {};
  try{
    // Which home does this link's code belong to? Anything that isn't a current code is refused.
    const token = body.token;
    if(typeof token !== 'string' || token.length < 20 || token.length > 100){ res.status(403).json({ error: 'bad-link' }); return; }
    const linksDoc = await db.collection('settings').doc('home-links').get();
    const links = linksDoc.exists ? linksDoc.data() : {};
    const jobId = Object.keys(links).find(id=>links[id] === token);
    const jobDoc = jobId ? await db.collection('jobs').doc(jobId).get() : null;
    if(!jobDoc || !jobDoc.exists){ res.status(403).json({ error: 'bad-link' }); return; }
    const job = { id: jobDoc.id, ...jobDoc.data() };

    // The buyer approving (and signing) or declining a change order the office sent them.
    if(body.action === 'decideChangeOrder'){
      const decision = body.decision;
      if(!['approved', 'declined'].includes(decision) || typeof body.changeOrderId !== 'string' || !body.changeOrderId){ res.status(400).json({ error: 'request' }); return; }
      const name = typeof body.name === 'string' ? body.name.trim().replace(/\s+/g, ' ').slice(0, 80) : '';
      const signature = typeof body.signature === 'string' ? body.signature : '';
      if(decision === 'approved'){
        if(name.length < 2){ res.status(400).json({ error: 'name' }); return; }
        // a drawn signature, sent as a small PNG
        if(!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(signature) || signature.length < 400 || signature.length > 300000){ res.status(400).json({ error: 'signature' }); return; }
      }
      const ref = db.collection('change-orders').doc(body.changeOrderId);
      const result = await db.runTransaction(async tx=>{
        const doc = await tx.get(ref);
        // it has to be this home's change order, and still waiting for an answer
        if(!doc.exists || doc.data().houseId !== job.id) return 'not-yours';
        if(doc.data().status !== 'sent') return 'already-decided';
        const now = new Date().toISOString();
        tx.update(ref, {
          status: decision,
          decision: {
            by: decision === 'approved' ? name : (name || job.client || ''),
            at: now,
            signature: decision === 'approved' ? signature : '',
            // kept with the record of the signing
            device: String(req.get('User-Agent') || '').slice(0, 300),
            totalAgreed: decision === 'approved' ? (doc.data().total || 0) : null,
          },
          updatedAt: now,
        });
        return 'ok';
      });
      if(result !== 'ok'){ res.status(result === 'not-yours' ? 404 : 409).json({ error: result }); return; }
      res.json({ ok: true });
      return;
    }

    const today = todayIso();
    const [schedDoc, filesSnap, coSnap, notesSnap, saleDoc] = await Promise.all([
      db.collection('build-schedules').doc(job.id).get(),
      db.collection('house-files').where('houseId', '==', job.id).get(),
      db.collection('change-orders').where('houseId', '==', job.id).get(),
      db.collection('notes').where('houseId', '==', job.id).get(),
      db.collection('job-sales').doc(job.id).get(),
    ]);
    // The buyer opened their page (owner, 2026-12-07): the person who sent a change order hears the first time the buyer sees it.
    // The office's own "Preview" sends preview:true and isn't counted.
    if(body.preview !== true){
      const nowIso = new Date().toISOString(), label = [job.community, job.lot ? 'Lot ' + job.lot : '', job.client].filter(Boolean).join(' · ');
      const seen = job.buyerSeen || {};
      await db.collection('jobs').doc(job.id).set({ buyerSeen: { first: seen.first || nowIso, last: nowIso, n: (Number(seen.n) || 0) + 1 } }, { merge: true }).catch(()=>{});
      for(const d of coSnap.docs){
        const c = d.data();
        if(c.status !== 'sent' || c.buyerSeenAt) continue;
        await d.ref.update({ buyerSeenAt: nowIso }).catch(()=>{});
        await notifyBuyerSeen(c.createdBy && c.createdBy.uid, `The buyer opened change order #${c.number || ''}${c.title ? ' — ' + c.title : ''} on their page.`,
          `house.html?id=${encodeURIComponent(job.id)}#changeorders`, label).catch(err=>logger.error('buyerSeen notice failed', err));
      }
    }
    // What the home costs now and why it changed (owner, 2026-12-07): the price agreed at signing, then each approved change order with
    // its date. Change orders approved before the price was recorded are already inside it (homes brought over from BuilderTrend).
    let price = null;
    const sale = saleDoc.exists ? saleDoc.data() : null;
    if(sale && sale.price > 0){
      const since = sale.setAt || '';
      const changes = coSnap.docs.map(d=>d.data()).filter(c=>c.status === 'approved' && c.decision && c.decision.at && c.decision.at > since)
        .map(c=>({ number: c.number || 0, title: c.title || '', amount: Number(c.decision.totalAgreed != null ? c.decision.totalAgreed : c.total) || 0, at: c.decision.at }))
        .sort((a, b)=>a.at.localeCompare(b.at));
      price = { contract: sale.price, at: since, changes, now: Math.round((sale.price + changes.reduce((t, c)=>t + c.amount, 0)) * 100) / 100 };
    }
    // Updates the office chose to post for the buyer ("Show this on the homeowner's page" on a note).
    // Only those — never the team's other notes — and without saying which staff member wrote it.
    const updates = [];
    notesSnap.forEach(d=>{
      const n = d.data();
      if(n.forBuyer !== true) return;
      updates.push({ id: d.id, text: n.text || '', at: n.at || '', photos: (Array.isArray(n.photos) ? n.photos : []).filter(u=>typeof u === 'string').slice(0, 12) });
    });
    updates.sort((a, b)=>(b.at || '').localeCompare(a.at || ''));
    // The calendar: each step and its dates, as soon as the home has a schedule — draft or sent
    // (the owner's choice, 2026-10-07). Plain step names and dates only — no subcontractors.
    const sched = schedDoc.exists ? schedDoc.data() : null;
    const schedule = sched
      ? (sched.tasks || []).filter(t=>t.start && t.end).map(t=>({ id: t.id || '', title: plainTitle(t.title), phase: t.phase || '', start: t.start, end: t.end, done: !!t.done }))
      : null;
    // Change orders the office has sent — never drafts. The buyer sees what's being changed
    // and the price, not which subcontractor does the work.
    const changeOrders = [];
    coSnap.forEach(d=>{
      const c = d.data();
      if(!['sent', 'approved', 'declined'].includes(c.status)) return;
      changeOrders.push({
        id: d.id, number: c.number || 0, title: c.title || '', note: c.note || '', status: c.status,
        items: (c.items || []).map(i=>({ desc: i.desc || '', price: Number(i.price) || 0 })),
        total: Number(c.total) || 0, sentAt: c.sentAt || '',
        decidedBy: (c.decision && c.decision.by) || '', decidedAt: (c.decision && c.decision.at) || '',
      });
    });
    changeOrders.sort((a, b)=>(b.number || 0) - (a.number || 0));

    // Progress: how far along, which phase, what's happening now and what's next — no sub names.
    // how many photos were posted against each task, so finished steps can show their pictures
    const photosPerTask = {};
    // A buyer only ever sees the photos the office has picked for them ("Show to customer" on the home's page).
    filesSnap.forEach(d=>{ const f = d.data(); if(f.kind === 'photo' && f.shared === true && f.taskId) photosPerTask[f.taskId] = (photosPerTask[f.taskId] || 0) + 1; });

    let progress = null;
    if(schedDoc.exists){
      const tasks = (schedDoc.data().tasks || []).filter(t=>t.start);
      const isDone = t=>!!t.done || t.end < today;
      const isNow = t=>!isDone(t) && t.start <= today;
      const phases = [];
      tasks.forEach(t=>{
        const name = t.phase || 'General';
        let p = phases.find(x=>x.name === name);
        if(!p){ p = { name, total: 0, done: 0, active: false, tasks: [] }; phases.push(p); }
        p.total++;
        if(isDone(t)) p.done++;
        if(isNow(t)) p.active = true;
        // each step of the phase: its name, where it stands, and how many photos it has — no dates, no sub names
        p.tasks.push({ id: t.id || '', title: plainTitle(t.title), state: isDone(t) ? 'done' : (isNow(t) ? 'now' : 'upcoming'), photos: photosPerTask[t.id] || 0 });
      });
      const done = tasks.filter(isDone).length;
      progress = {
        percent: tasks.length ? Math.round(done / tasks.length * 100) : 0,
        phases: phases.map(p=>({ name: p.name, state: p.done === p.total ? 'done' : (p.active || p.done > 0 ? 'now' : 'upcoming'), tasks: p.tasks })),
        now: tasks.filter(isNow).map(t=>plainTitle(t.title)),
        next: tasks.filter(t=>!isDone(t) && t.start > today).slice(0, 3).map(t=>plainTitle(t.title)),
      };
    }

    const photos = [], plans = [], folders = [];
    filesSnap.forEach(d=>{
      const f = d.data();
      if(f.kind === 'folder'){ if(f.name) folders.push(f.name); }
      else if(f.kind === 'plan') plans.push({ id: d.id, name: f.name || 'Plan', url: f.url || '', at: f.uploadedAt || '' });
      else if(f.shared === true) photos.push({ id: d.id, url: f.url || '', folder: f.folder || '', caption: f.caption || '', taskId: f.taskId || '', at: f.uploadedAt || '' });
    });
    photos.sort((a, b)=>(b.at || '').localeCompare(a.at || '')); // newest first
    plans.sort((a, b)=>(a.name || '').localeCompare(b.name || ''));
    folders.sort((a, b)=>a.localeCompare(b, 'en', { sensitivity: 'base' }));

    res.json({
      today,
      home: { name: job.client || '', community: job.community || '', address: job.address || '', model: job.model || '' },
      dates: { walk: job.walk || '', move: job.move || '', settle: job.settle || '' },
      progress, photos, plans, folders, changeOrders, updates: updates.slice(0, 40), schedule, price,
    });
  } catch(err){
    logger.error('homePortal failed', err);
    res.status(500).json({ error: 'server' });
  }
});

/* ============================================================
   Emailing subs
   ============================================================ */
function buildEmail(sub, items, link, kind, note){
  const lines = items.map(i=>({
    title: i.t.title,
    when: i.t.start === i.t.end ? niceDate(i.t.start) : `${niceDate(i.t.start)} – ${niceDate(i.t.end)}`,
    where: houseName(i.sched),
    address: i.sched.address || '',
    // the dates they were told before, when this job has been moved
    was: i.was ? (i.was.start === i.was.end ? niceDate(i.was.start) : `${niceDate(i.was.start)} – ${niceDate(i.was.end)}`) : '',
  }));
  const n = lines.length;
  const oneHouse = new Set(items.map(i=>i.houseId)).size === 1 ? houseName(items[0].sched) : '';
  let subject, intro;
  if(kind === 'reminder'){
    subject = n === 1 ? `Reminder — please confirm: ${lines[0].title}, ${lines[0].when}` : `Reminder — ${n} Alden Homes jobs still need your answer`;
    intro = `We haven't heard back on the following. Please approve or decline each one — you can also send us a note if you have a question or need different dates.`;
  } else if(kind === 'changed'){
    const moved = lines.filter(l=>l.was).length;
    subject = n === 1 ? `${moved ? 'Dates moved' : 'New job'} — please confirm: ${lines[0].title}, ${lines[0].when}`
      : (moved ? `Dates moved — ${n} Alden Homes jobs to confirm` : `Schedule update — ${n} Alden Homes jobs to confirm`);
    intro = moved === n ? `The dates for the ${n === 1 ? 'job' : 'jobs'} below have moved. Please approve or decline the new dates — you can also send us a note if you have a question or need different dates.`
      : moved ? `Some of the dates below have moved, and some jobs are new. Please approve or decline each one — you can also send us a note if you have a question or need different dates.`
      : `The schedule below is new. Please approve or decline each one — you can also send us a note if you have a question or need different dates.`;
  } else {
    subject = oneHouse ? `Alden Homes schedule — ${oneHouse} (${n} job${n === 1 ? '' : 's'} to confirm)` : `Alden Homes — ${n} jobs to confirm`;
    intro = `Alden Homes has you scheduled for the following${oneHouse ? ' at ' + oneHouse : ''}. Please approve or decline each one — you can also send us a note if you have a question or need different dates.`;
  }
  const text = [
    `Hi ${sub.name || ''},`, '', intro, '', ...(note ? [note, ''] : []),
    ...lines.map(l=>`- ${l.title} — ${l.when}${l.was ? ` (moved — was ${l.was})` : ''}\n  ${l.where}${l.address ? ' — ' + l.address : ''}`),
    '', `Approve or decline here (no login needed): ${link}`, '', 'Thank you,', 'Alden Homes',
  ].join('\n');
  // Built from plain tables with the colours set on the cells, which is what email apps
  // (Gmail, Outlook, phone mail) render reliably. The button is a full-width block so it's
  // easy to hit with a thumb, and the link is also written out in case a mail app hides buttons.
  const font = 'font-family:Arial,Helvetica,sans-serif;';
  const html = `<table width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f5f4ef"><tr><td align="center" style="padding:24px 12px;">
  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;" bgcolor="#ffffff">
    <tr><td bgcolor="#4B4F54" style="padding:20px 24px;${font}font-size:20px;font-weight:bold;color:#ffffff;">Alden Homes<br><span style="font-size:13px;font-weight:normal;color:#d9dccb;">${kind === 'reminder' ? 'Reminder — jobs waiting on your answer' : (kind === 'changed' ? 'Schedule update' : 'Jobs to confirm')}</span></td></tr>
    <tr><td style="padding:22px 24px 4px;${font}font-size:15px;line-height:1.5;color:#33363a;">Hi ${esc(sub.name || '')},<br><br>${esc(intro)}</td></tr>
    ${note ? `<tr><td style="padding:12px 24px 2px;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="#fdf0dc" style="padding:11px 14px;border-left:4px solid #c98a2b;${font}font-size:14px;line-height:1.5;color:#33363a;">${esc(note).replace(/\n/g, '<br>')}</td></tr></table></td></tr>` : ''}
    <tr><td style="padding:10px 24px 4px;">
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        ${lines.map(l=>`<tr><td style="padding:13px 0;border-top:1px solid #e2ddd0;${font}color:#33363a;">
          <div style="font-size:16px;font-weight:bold;color:#4B4F54;">${esc(l.title)}</div>
          <div style="font-size:15px;font-weight:bold;padding-top:3px;">${esc(l.when)}</div>
          ${l.was ? `<div style="font-size:13px;color:#b3452f;padding-top:3px;">Moved &mdash; was ${esc(l.was)}</div>` : ''}
          <div style="font-size:13px;color:#6b6f72;padding-top:3px;">${esc(l.where)}${l.address ? '<br>' + esc(l.address) : ''}</div></td></tr>`).join('')}
      </table>
    </td></tr>
    <tr><td style="padding:14px 24px 0;">
      <table width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#3f7a4e" style="padding:17px 12px;${font}font-size:18px;font-weight:bold;"><a href="${esc(link)}" style="color:#ffffff;text-decoration:none;">Approve or decline my jobs &rarr;</a></td></tr></table>
    </td></tr>
    <tr><td style="padding:10px 24px 0;${font}font-size:13px;line-height:1.5;color:#6b6f72;">No login needed — this link is just for you. It also shows all your Alden Homes jobs, with plans and photos for each house.</td></tr>
    <tr><td style="padding:10px 24px 0;${font}font-size:12px;line-height:1.5;color:#8a8f94;word-break:break-all;">Button not working? Copy this link: ${esc(link)}</td></tr>
    <tr><td style="padding:20px 24px 24px;${font}font-size:15px;color:#33363a;">Thank you,<br>Alden Homes</td></tr>
  </table>
  </td></tr></table>`;
  return { subject, text, html };
}

// What the office has set on the hub's Admin Settings page (settings/notifications).
// Read fresh every time, so switching emails off there takes effect straight away.
async function notifySettings(){
  const doc = await db.collection('settings').doc('notifications').get();
  const s = doc.exists ? doc.data() : {};
  return {
    paused: !!s.paused,
    remindAfterDays: Number(s.remindAfterDays) > 0 ? Number(s.remindAfterDays) : DEFAULT_REMIND_AFTER_DAYS,
    // never set = the testing note; saved as empty = no note
    emailNote: typeof s.emailNote === 'string' ? s.emailNote.trim().slice(0, 600) : DEFAULT_EMAIL_NOTE,
    replyTo: typeof s.replyTo === 'string' ? s.replyTo.trim() : '',
  };
}

// Email each sub their list. `bySub` is { subId: [{ houseId, sched, t }] }.
// Returns who was emailed, who was skipped (no email address) and who failed.
async function emailSubs(bySub, kind, settings){
  const outcome = { asked: [], emailed: [], skipped: [], failed: [] };
  const subIds = Object.keys(bySub);
  if(!subIds.length) return outcome;

  const nodemailer = require('nodemailer');
  const transport = nodemailer.createTransport({ service: 'gmail', // Google shows app passwords in groups of four with spaces; strip them in case they were pasted that way.
    auth: { user: MAIL_USER.value(), pass: GMAIL_APP_PASSWORD.value().replace(/\s+/g, '') } });
  const from = `"${MAIL_NAME.value()}" <${MAIL_USER.value()}>`;
  const replyTo = (settings && settings.replyTo) || MAIL_REPLY_TO.value() || undefined;

  for(const subId of subIds){
    const doc = await db.collection('subs').doc(subId).get();
    if(!doc.exists){ logger.warn('Task assigned to a vendor that no longer exists', { subId }); continue; }
    const sub = { id: subId, ...doc.data() };
    // Texting isn't connected yet, so everyone with an email address gets email for now.
    // A vendor can have several addresses (office, scheduler, owner) — everyone listed gets it.
    const recipients = String(sub.email || '').split(/[;,]/).map(s=>s.trim()).filter(Boolean);
    if(!recipients.length){ outcome.skipped.push(sub.name || subId); continue; }
    // Every sub gets a personal link automatically the first time they're emailed.
    if(!sub.linkToken){
      sub.linkToken = newToken();
      await doc.ref.update({ linkToken: sub.linkToken });
    }
    const items = bySub[subId].sort((a, b)=>a.t.start.localeCompare(b.t.start));
    // "Send again" after dates were moved is a date-change email, not a brand-new request
    const mail = buildEmail(sub, items, `${PORTAL_URL}?k=${encodeURIComponent(sub.linkToken)}`, kind === 'new' && items.some(i=>i.was) ? 'changed' : kind, settings && settings.emailNote);
    try{
      await transport.sendMail({ from, replyTo, to: recipients, subject: mail.subject, text: mail.text, html: mail.html });
      outcome.emailed.push(sub.name || subId);
      items.forEach(i=>outcome.asked.push({ houseId: i.houseId, taskId: i.t.id, subId, start: i.t.start, end: i.t.end }));
    } catch(err){
      outcome.failed.push(sub.name || subId);
      logger.error('Could not email a sub', { sub: sub.name, error: String(err) });
    }
  }
  return outcome;
}

// If a sub was already told dates for this job and the job has since moved, the dates they were told.
function movedFrom(t, subId){
  const asked = t.asked && t.asked[subId];
  return asked && asked.start && (asked.start !== t.start || asked.end !== t.end) ? { start: asked.start, end: asked.end } : null;
}

// Note on each task which dates each sub was asked about, and when — so they aren't asked
// again until the dates change or a reminder is due. `extra` is merged onto the house record.
async function recordAsked(asked, extraByHouse){
  const byHouse = {};
  asked.forEach(a=>{ (byHouse[a.houseId] = byHouse[a.houseId] || []).push(a); });
  Object.keys(extraByHouse || {}).forEach(id=>{ byHouse[id] = byHouse[id] || []; });
  const now = new Date().toISOString();
  for(const houseId of Object.keys(byHouse)){
    const ref = db.collection('build-schedules').doc(houseId);
    await db.runTransaction(async tx=>{
      const doc = await tx.get(ref);
      if(!doc.exists) return;
      const tasks = doc.data().tasks || [];
      byHouse[houseId].forEach(a=>{
        const t = tasks.find(x=>x.id === a.taskId);
        if(t) t.asked = { ...(t.asked || {}), [a.subId]: { start: a.start, end: a.end, at: now } };
      });
      tx.update(ref, { tasks, ...((extraByHouse || {})[houseId] || {}) });
    });
  }
}

/* ============================================================
   hubApi — things the staff pages need that only the server can do.
   Every call must carry the signed-in staff member's Firebase ID token.
   ============================================================ */
async function staffFromRequest(req){
  const m = /^Bearer (.+)$/.exec(req.get('Authorization') || '');
  if(!m) return null;
  try{
    const who = await admin.auth().verifyIdToken(m[1]);
    // homeowners using the public service form are signed in anonymously — they are not staff
    if(!who.firebase || who.firebase.sign_in_provider === 'anonymous') return null;
    return who;
  } catch(err){ return null; }
}
/* Who can open what (owner, 2026-12-28). Custom claims on the login: hubFull = everything, including settings and other people's access;
   otherwise hubApps = the apps ticked for them in Admin Settings → Team (never set = HUB_EVERYDAY). Looked up on the login itself, not
   read from the token, so a change counts straight away. Only hubApi setAccess changes them. */
const HUB_APPS = ['schedule', 'construction', 'punch', 'selections', 'leads', 'livemap', 'packets', 'service', 'invoices', 'permits', 'jobcost', 'history'];
const HUB_EVERYDAY = HUB_APPS.slice(0, 7);
const accessOf = claims=>{ const c = claims || {}; return { full: c.hubFull === true, apps: c.hubFull === true ? HUB_APPS : Array.isArray(c.hubApps) ? c.hubApps.filter(a=>HUB_APPS.includes(a)) : HUB_EVERYDAY }; };
async function hubAccess(who){
  let a = { full: false, apps: [] };
  try{ a = accessOf((await admin.auth().getUser(who.uid)).customClaims); } catch(err){ logger.error('hubAccess', { error: String(err) }); }
  return { ...a, can: app=>a.apps.includes(app) };
}
function staffName(user){
  return user.displayName || String(user.email || '').split('@')[0] || 'Someone';
}

/* What a home being built is checked against, from Cost History, for its home style ("Stanford B" matches "Stanford"; the longest
   matching style wins, "Alden 2.1 B" -> "Alden 2.1"):
   - gp: the share of the sale price kept as gross profit, averaged over the latest 8 builds that have it -> budget = sold x (1 - gp)
   - codes: { code: { name, avg, from, date } } = what each cost code cost on the LAST home of that style built (owner, 2026-10-14:
     older homes can be years out of date). A code the last home didn't have comes from the most recent home that did. `avg` keeps
     its name so the pages didn't have to change; it is that one home's amount.
   - last: { from, date } = the last home built. The home itself is left out when it's already in Cost History. */
/* Sale prices of homes closed in the past year, read from BuilderTrend's Job Price Summary (2026-10-14): functions/bt-sales.json,
   git-excluded like the seed, keyed "AP 103" = { btId, base, selTotal, coTotal, final, lines:[{ bt, title, choice, price }], cos:[{ title, price, date }] }.
   Written ONCE (marker import-log/bt-sales-2026-10) onto the matching cost-history rows as sale / saleBase / saleLines / saleCOs ...
   (the spreadsheet's own gp is left alone), and onto job-sales for homes in the hub's list that have no sale price yet. */
let BT_SALES = null;
try{ BT_SALES = require('./bt-sales.json'); } catch(e){ /* not deployed with it */ }
async function applyBtSales(){
  if(!BT_SALES) return;
  const mark = db.collection('import-log').doc('bt-sales-2026-10');
  if((await mark.get()).exists) return;
  const [hist, jobs, sales] = await Promise.all([db.collection('cost-history').get(), db.collection('jobs').get(), db.collection('job-sales').get()]);
  if(hist.empty) return;   // the starting history is written first (historyList)
  const lotKey = l=>String(l == null ? '' : l).toLowerCase().replace(/lot|#|\s/g, '').replace(/^0+(?=\d)/, '');
  const find = (comm, lot)=>Object.entries(BT_SALES).find(([k])=>{ const [c, n] = k.split(' '); return c === String(comm || '').toUpperCase() && lotKey(n) === lotKey(lot); });
  const now = new Date().toISOString(), had = new Set(sales.docs.map(d=>d.id));
  const batch = db.batch(); let rows = 0, homes = 0;
  hist.docs.forEach(d=>{ const h = d.data(), hit = find(h.comm, h.lot); if(!hit) return; const x = hit[1];
    batch.update(d.ref, { sale: x.final, saleBase: x.base, saleSelections: x.selTotal, saleChangeOrders: x.coTotal, saleLines: x.lines, saleCOs: x.cos,
      btJobId: x.btId, saleSource: 'buildertrend', saleAt: now }); rows++; });
  jobs.docs.forEach(d=>{ const j = d.data(), hit = find(j.community, j.lot); if(!hit || had.has(d.id)) return; const x = hit[1];
    batch.set(db.collection('job-sales').doc(d.id), { price: x.final, lines: [{ bt: '', title: 'Base price', choice: '', price: x.base }, ...x.lines,
      ...x.cos.map(c=>({ bt: 'CO', title: 'Change order', choice: c.title, price: c.price }))], source: 'buildertrend',
      note: 'From the BuilderTrend Job Price Summary', setAt: now, setBy: 'BuilderTrend import' }); homes++; });
  batch.set(mark, { at: now, rows, homes });
  await batch.commit();
  logger.info('BuilderTrend sale prices applied', { rows, homes });
}
/* The same 27 homes as ordinary CLOSED homes (owner, 2026-10-14: "treated like any other home" — home page, notes, files, homeowner
   link). A home already in the hub's list (same development + lot) is left alone. New ones get a jobs doc with the settlement date
   from Cost History (a settle date in the past is what makes a home "closed" across the hub), the style, the street address and the
   buyers/contact from BuilderTrend, plus their job-sales record. Once only: marker import-log/bt-homes-2026-10. */
/* Homes the owner sent paperwork for by hand. Each is added once (marker import-log/manual-<key>) as a closed home if the hub doesn't
   have it (same development + lot), and gets its sale price in job-sales if it has none. CL 109: the Rivet model, sold to the
   Wamshers by agreement of sale 5/30/2026 for $766,800 (incl. building a 3rd car garage), settlement 6/30/2026; at the Cliffs the
   price includes the lot. Buyer contact details are not on file. */
const MANUAL_HOMES = [
  { key: 'CL 109', model: 'Rivet', settle: '2026-06-30', client: 'Lonnie & Jenine Wamsher', address: '412 Cannon Way', price: 766800,
    note: 'Agreement of sale 5/30/2026, incl. building a 3rd car garage; the price includes the lot' },
];
async function addManualHomes(){
  const lotKey = l=>String(l == null ? '' : l).toLowerCase().replace(/lot|#|\s/g, '').replace(/^0+(?=\d)/, '');
  let jobs = null;
  for(const h of MANUAL_HOMES){
    const mark = db.collection('import-log').doc('manual-' + h.key.replace(/\s+/g, '-'));
    if((await mark.get()).exists) continue;
    jobs = jobs || await db.collection('jobs').get();
    const [comm, lot] = h.key.split(' ');
    const found = jobs.docs.find(d=>String(d.data().community || '').toUpperCase() === comm && lotKey(d.data().lot) === lotKey(lot));
    const now = new Date().toISOString();
    const ref = found ? found.ref : db.collection('jobs').doc();
    if(!found) await ref.set({ community: comm, lot, model: h.model, client: h.client, address: h.address, phone: '', email: '', filesUrl: '', plan: '',
      draftsman: '', fndn: '', walk: '', move: '', settle: h.settle, addedFrom: 'contract', addedAt: now });
    const sale = db.collection('job-sales').doc(ref.id);
    if(!(await sale.get()).exists) await sale.set({ price: h.price, source: 'typed', note: h.note, setAt: now, setBy: 'From the contract' });
    await mark.set({ at: now, houseId: ref.id, created: !found });
    logger.info('Home from a contract', { key: h.key, houseId: ref.id, created: !found });
  }
}
async function addClosedHomes(){
  if(!BT_SALES) return;
  const mark = db.collection('import-log').doc('bt-homes-2026-10');
  if((await mark.get()).exists) return;
  const [hist, jobs, sales] = await Promise.all([db.collection('cost-history').get(), db.collection('jobs').get(), db.collection('job-sales').get()]);
  if(hist.empty) return;
  const lotKey = l=>String(l == null ? '' : l).toLowerCase().replace(/lot|#|\s/g, '').replace(/^0+(?=\d)/, '');
  const same = (c1, l1, c2, l2)=>String(c1 || '').toUpperCase() === String(c2 || '').toUpperCase() && lotKey(l1) === lotKey(l2);
  const now = new Date().toISOString(), had = new Set(sales.docs.map(d=>d.id));
  const batch = db.batch(); const added = [], already = [];
  for(const [k, x] of Object.entries(BT_SALES)){
    const [comm, lot] = k.split(' ');
    const existing = jobs.docs.find(d=>same(d.data().community, d.data().lot, comm, lot));
    if(existing){ already.push(k); continue; }
    const h = (hist.docs.find(d=>same(d.data().comm, d.data().lot, comm, lot)) || { data: ()=>({}) }).data();
    const ref = db.collection('jobs').doc();
    const home = x.home || {};
    batch.set(ref, { community: comm, lot, model: h.model || '', client: home.client || '', address: home.address || '', phone: home.phone || '', email: home.email || '',
      filesUrl: '', plan: '', draftsman: '', fndn: '', walk: '', move: '', settle: /^\d{4}-\d{2}-\d{2}$/.test(h.date || '') ? h.date : '',
      btJobId: x.btId, addedFrom: 'buildertrend', addedAt: now });
    if(!had.has(ref.id)) batch.set(db.collection('job-sales').doc(ref.id), { price: x.final, lines: [{ bt: '', title: 'Base price', choice: '', price: x.base }, ...x.lines,
      ...x.cos.map(c=>({ bt: 'CO', title: 'Change order', choice: c.title, price: c.price }))], source: 'buildertrend',
      note: 'From the BuilderTrend Job Price Summary', setAt: now, setBy: 'BuilderTrend import' });
    added.push(k);
  }
  batch.set(mark, { at: now, added, already });
  await batch.commit();
  logger.info('Closed homes added from BuilderTrend', { added: added.length, already });
}
/* Owner, 2026-10-14: for the 7 homes whose spreadsheet GP was far from BuilderTrend's final price minus cost, use BuilderTrend's
   final price: gp = (sale - total) / sale. The spreadsheet's figure is kept as gpSheet; gpSource = 'buildertrend'. Once only
   (marker import-log/bt-gp-2026-10), after the sale prices are on the rows. */
const BT_GP_HOMES = ['AP 411', 'IM 141', 'OS 121', 'MM 120', 'ET 293', 'OS 256', 'MM 70'];
async function useBtGp(){
  const mark = db.collection('import-log').doc('bt-gp-2026-10');
  if((await mark.get()).exists) return;
  if(!(await db.collection('import-log').doc('bt-sales-2026-10').get()).exists) return;   // sale prices not on the rows yet
  const hist = await db.collection('cost-history').get();
  const batch = db.batch(), done = [];
  hist.docs.forEach(d=>{ const h = d.data(); const k = String(h.comm || '').toUpperCase() + ' ' + String(h.lot || '').replace(/^0+(?=\d)/, '');
    if(!BT_GP_HOMES.includes(k) || !(h.sale > 0) || !(h.total > 0)) return;
    batch.update(d.ref, { gpSheet: typeof h.gp === 'number' ? h.gp : null, gp: Math.round((h.sale - h.total) / h.sale * 10000) / 10000, gpSource: 'buildertrend' });
    done.push(k); });
  batch.set(mark, { at: new Date().toISOString(), done });
  await batch.commit();
  logger.info('Gross profit from BuilderTrend prices', { done });
}
/* Base overhead charged to every house (owner, 2026-10-14: $3,200, changeable in Admin Settings → Job costing). Kept in
   settings/job-costing { overhead } and read/written only through hubApi (costSettings), so no security rule is needed.
   It is added to a home's costs wherever costs are compared with the sale price (home card, Job Costing, Cost History gp); the
   cost codes themselves don't include it. */
const OVERHEAD_DEFAULT = 3200;
/* ---- The buyer's private link (settings/home-links { jobId: code }) and emails to buyers (owner, 2026-12-07) ---- */
const HOME_URL = 'https://aldenhomes.github.io/AldenHomesHUB/home.html';
async function homeLinkFor(jobId){
  const ref = db.collection('settings').doc('home-links');
  const doc = await ref.get(), links = doc.exists ? doc.data() : {};
  if(typeof links[jobId] === 'string' && links[jobId].length >= 20) return `${HOME_URL}?k=${encodeURIComponent(links[jobId])}`;
  const code = newToken();
  await ref.set({ [jobId]: code }, { merge: true });
  return `${HOME_URL}?k=${encodeURIComponent(code)}`;
}
// "a@x.com; b@y.com" → valid addresses only (at most 4)
function emailList(v){
  return [...new Set(String(v || '').split(/[;,\s]+/).map(x=>x.trim().toLowerCase()).filter(x=>/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(x)))].slice(0, 4);
}
const MAIL_FONT = 'font-family:Arial,Helvetica,sans-serif;';
function mailShell(heading, inner){
  return `<table width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f5f4ef"><tr><td align="center" style="padding:24px 12px;">
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;" bgcolor="#ffffff">
      <tr><td bgcolor="#4B4F54" style="padding:20px 24px;${MAIL_FONT}font-size:20px;font-weight:bold;color:#ffffff;">Alden Homes<br><span style="font-size:13px;font-weight:normal;color:#d9dccb;">${esc(heading)}</span></td></tr>
      ${inner}
    </table></td></tr></table>`;
}
function mailButton(href, text){
  return `<tr><td style="padding:16px 24px 0;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#3f7a4e" style="padding:16px 12px;${MAIL_FONT}font-size:17px;font-weight:bold;"><a href="${esc(href)}" style="color:#ffffff;text-decoration:none;">${esc(text)} &rarr;</a></td></tr></table></td></tr>
      <tr><td style="padding:10px 24px 24px;${MAIL_FONT}font-size:12px;line-height:1.5;color:#8a8f94;word-break:break-all;">Button not working? Copy this link: ${esc(href)}</td></tr>`;
}
function mailPara(html){ return `<tr><td style="padding:22px 24px 4px;${MAIL_FONT}font-size:15px;line-height:1.5;color:#33363a;">${html}</td></tr>`; }
function buyerGreeting(job){ const n = String(job.client || '').trim(); return n ? `Hi ${n},` : 'Hello,'; }
async function mailTransport(){
  const nodemailer = require('nodemailer');
  return nodemailer.createTransport({ service: 'gmail', auth: { user: MAIL_USER.value(), pass: GMAIL_APP_PASSWORD.value().replace(/\s+/g, '') } });
}
// The welcome email with the buyer's own page (sent after signing, or again from the home's page)
async function sendHomeLinkEmail(job, to){
  const link = await homeLinkFor(job.id);
  const settings = await notifySettings();
  const transport = await mailTransport();
  const where = job.address ? ` at ${job.address}` : '';
  await transport.sendMail({
    from: `"Alden Homes" <${MAIL_USER.value()}>`, replyTo: settings.replyTo || MAIL_REPLY_TO.value() || undefined, to,
    subject: 'Your Alden Homes page',
    text: `${buyerGreeting(job)}\n\nThank you for choosing Alden Homes. Your new home${where} has its own private page. On it you can follow the build, see dates and photos, and review and sign any change orders.\n\nOpen your page: ${link}\n\nKeep this email — the link is just for you, no password needed.\n\nAlden Homes`,
    html: mailShell('Your home\'s own page', mailPara(`${esc(buyerGreeting(job))}<br><br>Thank you for choosing Alden Homes. Your new home${esc(where)} has its own private page. On it you can follow the build, see dates and photos, and review and sign any change orders.<br><br>Keep this email: the link is just for you, no password needed.`) + mailButton(link, 'Open my home\'s page')),
  });
  return link;
}

/* ---- Cost History row for a closed home (from its imported costs). Used by hubApi historyAdd and, each morning,
   by historyAuto for homes that settled (owner, 2026-12-07: "when a home is completed that home data should move into historic data") ---- */
async function historyRowFor(houseId, opts, by){
  opts = opts || {};
  const [costDoc, jobDoc, saleDoc] = await Promise.all([db.collection('job-costs').doc(houseId || '-').get(), db.collection('jobs').doc(houseId || '-').get(),
    db.collection('job-sales').doc(houseId || '-').get()]);
  if(!houseId || !costDoc.exists || !jobDoc.exists) return null;
  const c = costDoc.data(), j = jobDoc.data();
  const num = v=>{ const x = Number(v); return isFinite(x) && x > 0 ? x : null; };
  const byCode = {};
  Object.entries(c.byCode || {}).forEach(([code, b])=>{ if(b && b.total) byCode[code] = { name: b.name || '', total: b.total, ...(b.labor ? { labor: b.labor } : {}) }; });
  const model = String(opts.model || j.model || '').trim().slice(0, 60);
  const row = { comm: String(j.community || '').toUpperCase(), lot: String(j.lot || ''), model, base: model.replace(/\s*\(.*\)\s*$/, '').trim(),
    date: /^\d{4}-\d{2}-\d{2}$/.test(opts.date || '') ? opts.date : (j.settle || new Date().toISOString().slice(0, 10)),
    sqft: num(opts.sqft) || num(j.sqft), gp: null, total: c.total || 0, byCode, source: 'quickbooks', houseId, project: c.project || '',
    addedAt: new Date().toISOString(), addedBy: by, costsAt: c.importedAt || '' };
  row.overhead = await getOverhead();
  if(typeof opts.gp === 'number' && opts.gp > -1 && opts.gp < 1) row.gp = opts.gp;
  else if(saleDoc.exists && saleDoc.data().price > 0){ row.sale = saleDoc.data().price; row.gp = Math.round((row.sale - (c.lotCost || 0) - row.total - row.overhead) / (row.sale - (c.lotCost || 0)) * 10000) / 10000; }   // the lot comes off the sale before dividing (office's method)
  if(c.lotCost) row.lotCost = c.lotCost;
  if(typeof j.basement === 'boolean') row.bsmtSet = j.basement;
  await db.collection('cost-history').doc('qb-' + houseId).set(row);
  return row;
}
// Homes that settle from this date on are added by themselves; older closed homes are added by hand from Job Costing
// (the QuickBooks sandbox imports on some older homes aren't real costs).
const HISTORY_AUTO_FROM = '2026-12-07';
exports.historyAuto = onSchedule({ schedule: 'every day 06:30', timeZone: TIME_ZONE }, async ()=>{
  const today = todayIso();
  const [jobsSnap, costsSnap, histSnap] = await Promise.all([db.collection('jobs').where('settle', '>=', HISTORY_AUTO_FROM).get(), db.collection('job-costs').get(),
    db.collection('cost-history').get()]);
  const costs = {}; costsSnap.forEach(d=>{ costs[d.id] = d.data(); });
  const hist = {}; histSnap.forEach(d=>{ hist[d.id] = d.data(); });
  let added = 0, refreshed = 0;
  for(const d of jobsSnap.docs){
    const j = d.data();
    if(!j.settle || j.settle >= today || j.historyOff === true || !costs[d.id]) continue;
    const row = hist['qb-' + d.id];
    if(!row){ await historyRowFor(d.id, {}, 'auto'); added++; continue; }
    // costs imported again after it was added (late invoices): bring the row up to date, unless someone added it by hand
    if(row.addedBy === 'auto' && (costs[d.id].importedAt || '') > (row.costsAt || row.addedAt || '')){ await historyRowFor(d.id, {}, 'auto'); refreshed++; }
  }
  logger.info('Cost History from closed homes', { added, refreshed });
});

async function getOverhead(){
  const d = await db.collection('settings').doc('job-costing').get();
  const v = d.exists ? d.data().overhead : null;
  return typeof v === 'number' && v >= 0 ? v : OVERHEAD_DEFAULT;
}
async function historyBuilds(){
  let builds = (await db.collection('cost-history').get()).docs.map(d=>d.data());
  if(!builds.length){ try{ builds = require('./cost-history-seed.json'); } catch(e){ /* no starting list deployed */ } }
  return builds.filter(b=>b.base);
}
// self = { id, community, lot } of the home being checked
/* Basements (owner, 2026-10-21: "models with basements always cost more. They didn't always mark it — the clear tell is if the
   foundation is way higher, or sometimes they marked it with a B"). A past build has a basement when someone set it by hand
   (bsmtSet true/false, from Cost History), else when its model is marked "(B)", else when its foundation (code 14, Footers/Found.)
   cost $20,000 or more — in the 136 builds, marked basements mostly ran $20k–43k there and the rest $6k–17k. A home being built
   uses jobs.basement (set when its selection sheet is signed), else "(B)" in its model, else its own code-14 cost so far. */
const BSMT_FOUNDATION = 20000;
const bsmtMarked = model=>/\(B\)|\bB\b/.test(String(model || ''));
function bsmtOf(b){
  if(typeof b.bsmtSet === 'boolean') return { on: b.bsmtSet, why: 'set' };
  if(bsmtMarked(b.model)) return { on: true, why: 'marked' };
  const fnd = ((b.byCode || {})['14'] || {}).total || 0;
  return fnd >= BSMT_FOUNDATION ? { on: true, why: 'foundation' } : { on: false, why: '' };
}
const homeBsmt = (job, byCode)=>job && typeof job.basement === 'boolean' ? job.basement
  : bsmtMarked(job && job.model) || (((byCode || {})['14'] || {}).total || 0) >= BSMT_FOUNDATION;
async function profitTarget(model, preloaded, self){
  const m = String(model || '').trim().toLowerCase();
  if(!m) return null;
  const lotKey = l=>String(l == null ? '' : l).toLowerCase().replace(/lot|#|\s/g, '').replace(/^0+(?=\d)/, '');
  const isSelf = b=>self && ((self.id && b.houseId === self.id)
    || (self.community && self.lot && String(b.comm || '').toUpperCase() === String(self.community).toUpperCase() && lotKey(b.lot) === lotKey(self.lot)));
  const builds = (preloaded || await historyBuilds()).filter(b=>!isSelf(b));
  const style = builds.map(b=>String(b.base)).filter(b=>m === b.toLowerCase() || m.startsWith(b.toLowerCase() + ' ') || m.startsWith(b.toLowerCase() + '('))
    .sort((a, b)=>b.length - a.length)[0];
  if(!style) return null;
  let same = builds.filter(b=>b.base === style).sort((a, b)=>String(b.date).localeCompare(String(a.date)));
  let bsmtLabel = '';
  if(self && typeof self.bsmt === 'boolean'){
    const match = same.filter(b=>bsmtOf(b).on === self.bsmt);
    if(match.length){ same = match; bsmtLabel = self.bsmt ? ' with a basement' : ' without a basement'; }
  }
  const label = b=>[b.comm, b.lot].filter(Boolean).join(' ') || b.model || style;
  const codes = {};
  same.forEach(b=>Object.entries(b.byCode || {}).forEach(([code, c])=>{
    if(codes[code] || !c || !(c.total > 0)) return;   // newest first, so the first one seen is the latest
    codes[code] = { name: c.name || '', avg: Math.round(c.total), from: label(b), date: String(b.date || '').slice(0, 10) };
  }));
  // and the average over the latest 8 builds of the style that had the code (mean, meanN), shown next to the last build's figure
  const recent = same.slice(0, 8), sums = {};
  recent.forEach(b=>Object.entries(b.byCode || {}).forEach(([code, c])=>{ if(c && c.total > 0){ const x = sums[code] = sums[code] || { t: 0, n: 0 }; x.t += c.total; x.n++; } }));
  Object.entries(sums).forEach(([code, x])=>{ if(codes[code]){ codes[code].mean = Math.round(x.t / x.n); codes[code].meanN = x.n; } });
  const withGp = same.filter(b=>typeof b.gp === 'number').slice(0, 8);
  return { style, bsmtLabel, n: withGp.length, gp: withGp.length ? Math.round(withGp.reduce((t, b)=>t + b.gp, 0) / withGp.length * 10000) / 10000 : null,
    recentN: recent.length, codes, last: same.length ? { from: label(same[0]), date: String(same[0].date || '').slice(0, 10) } : null };
}
exports.hubApi = onRequest({ cors: ALLOWED_ORIGINS, maxInstances: 10, ...(EMAIL_ON ? { secrets: [GMAIL_APP_PASSWORD] } : {}) }, async (req, res)=>{
  if(req.method !== 'POST'){ res.status(405).json({ error: 'method' }); return; }
  try{
    const who = await staffFromRequest(req);
    if(!who){ res.status(401).json({ error: 'sign-in' }); return; }
    const body = req.body || {};
    const access = await hubAccess(who), full = access.full;
    // which app each action belongs to; anything not listed (settings, names, access) needs a login that opens everything
    const NEEDS = { costsImport:['jobcost'], costsList:['jobcost'], costsGet:['jobcost'], saleSet:['jobcost'], historyAdd:['jobcost', 'history'], costsInvoices:['invoices'],
      historyList:['history'], historyBasement:['history'], historyRemove:['history'], vendorStats:['history'] }[body.action];
    if(!full && !['homeLinkEmail', 'staff'].includes(body.action) && !(NEEDS && NEEDS.some(access.can))){ res.status(403).json({ error: 'access' }); return; }

    // Admin Settings → Team: open everything, or just the apps ticked
    if(body.action === 'setAccess'){
      if(typeof body.uid !== 'string' || !body.uid || typeof body.full !== 'boolean'){ res.status(400).json({ error: 'uid' }); return; }
      if(body.uid === who.uid && !body.full){ res.status(400).json({ error: 'self' }); return; }   // nobody can lock themselves out
      const user = await admin.auth().getUser(body.uid).catch(()=>null);
      if(!user || !user.email){ res.status(404).json({ error: 'no-user' }); return; }
      const claims = { ...(user.customClaims || {}) };
      if(body.full){ claims.hubFull = true; delete claims.hubApps; }
      else { delete claims.hubFull; claims.hubApps = Array.isArray(body.apps) ? HUB_APPS.filter(a=>body.apps.includes(a)) : HUB_EVERYDAY; }
      await admin.auth().setCustomUserClaims(body.uid, claims);
      logger.info('Hub access changed', { who: who.email || who.uid, login: user.email, full: body.full, apps: claims.hubApps || 'all' });
      res.json({ uid: body.uid, full: body.full, apps: accessOf(claims).apps });
      return;
    }

    // Email the buyer the link to their own page (after signing, or again from the home's page). The addresses
    // confirmed in the pop-up become the home's email.
    if(body.action === 'homeLinkEmail'){
      const houseId = typeof body.houseId === 'string' ? body.houseId : '';
      const ref = db.collection('jobs').doc(houseId || '-'), doc = await ref.get();
      if(!houseId || !doc.exists){ res.status(404).json({ error: 'house' }); return; }
      const to = emailList(body.emails);
      if(!to.length){ res.status(400).json({ error: 'email' }); return; }
      if(!EMAIL_ON){ res.status(503).json({ error: 'email-off' }); return; }
      await sendHomeLinkEmail({ id: doc.id, ...doc.data() }, to);
      const sent = { at: new Date().toISOString(), to, by: who.email || who.uid };
      await ref.set({ email: to.join('; '), homeLinkSent: sent }, { merge: true });
      res.json({ ok: true, sent });
      return;
    }

    // Everyone with a hub login, for the @ menu in notes.
    if(body.action === 'staff'){
      const list = await admin.auth().listUsers(1000);
      const staff = list.users
        .filter(u=>u.email && !u.disabled)
        // name = what shows in notes and the @ menu; setName = what was typed on Admin Settings ('' if nothing yet)
        .map(u=>({ uid: u.uid, email: u.email, name: staffName(u), setName: u.displayName || '', ...(full ? accessOf(u.customClaims) : {}) }));
      // Two logins can share a name (the same person at two email addresses, say).
      // Add the email's domain to those so each one can be @mentioned on its own.
      const seen = {};
      staff.forEach(s=>{ const k = s.name.toLowerCase(); seen[k] = (seen[k] || 0) + 1; });
      staff.forEach(s=>{ if(seen[s.name.toLowerCase()] > 1) s.name = `${s.name} (${s.email.split('@')[1] || s.email})`; });
      staff.sort((a, b)=>a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
      res.json({ staff });
      return;
    }

    // Admin Settings → Team: give a login a proper name (e.g. "Blake" instead of "bam654").
    // It's stored on the login itself, so it shows everywhere that person is named.
    if(body.action === 'setName'){
      const name = typeof body.name === 'string' ? body.name.trim().replace(/\s+/g, ' ').slice(0, 40) : '';
      if(typeof body.uid !== 'string' || !body.uid){ res.status(400).json({ error: 'uid' }); return; }
      if(/[@<>]/.test(name)){ res.status(400).json({ error: 'name' }); return; }
      const user = await admin.auth().getUser(body.uid).catch(()=>null);
      if(!user || !user.email){ res.status(404).json({ error: 'no-user' }); return; }
      await admin.auth().updateUser(body.uid, { displayName: name || null });
      res.json({ uid: body.uid, name });
      return;
    }
    /* ---- Job costing: what each home has cost, from QuickBooks' "Project costs detail" report ----
       The office imports the report (one sheet, a line per bill/expense line). Each import REPLACES the costs of every home
       it covers, so importing the full ("All Dates") report again never counts anything twice. One doc per home:
       job-costs/{houseId} = { houseId, project, label, lines:[{date, vendor, type, num, account, memo, item, code, labor, amount}],
       total, byCode:{ code:{ name, material, labor, total } }, importedAt, importedBy, source } */
    if(body.action === 'costsImport'){
      const houses = Array.isArray(body.houses) ? body.houses.slice(0, 300) : [];
      if(!houses.length){ res.status(400).json({ error: 'empty' }); return; }
      const jobsSnap = await db.collection('jobs').get();
      const jobIds = new Set(jobsSnap.docs.map(d=>d.id)), jobData = {};
      jobsSnap.docs.forEach(d=>{ jobData[d.id] = d.data(); });
      // for the "a cost code went over the usual" notice: who wants it, and the past builds to compare with (loaded once)
      const [overWanted, builds] = await Promise.all([staffWanting('costOver'), historyBuilds()]);
      const mm = n=>'$' + Math.round(n).toLocaleString('en-US');
      const cut = (v, n)=>String(v == null ? '' : v).trim().slice(0, n);
      const now = new Date().toISOString();
      const done = [], skipped = [];
      for(const h of houses){
        const houseId = cut(h && h.houseId, 120);
        if(!houseId || !jobIds.has(houseId)){ skipped.push(cut(h && h.project, 80) || '?'); continue; }
        const lines = (Array.isArray(h.lines) ? h.lines : []).slice(0, 5000).map(l=>{
          const item = cut(l.item, 80), amount = Math.round((Number(l.amount) || 0) * 100) / 100;
          const m = item.match(/^(\d{1,3})\s*-/);
          const code = m ? Number(m[1]) : /roofing/i.test(item) ? 36 : /trim/i.test(item) ? 58 : /siding/i.test(item) ? 40 : 0;
          return { date: cut(l.date, 10), vendor: cut(l.vendor, 120), type: cut(l.type, 40), num: cut(l.num, 60), account: cut(l.account, 80),
                   memo: cut(l.memo, 200), item, code, labor: /labor/i.test(item), amount };
        }).filter(l=>l.amount !== 0 || l.item);
        const byCode = {};
        lines.forEach(l=>{
          const b = byCode[l.code] = byCode[l.code] || { name: '', material: 0, labor: 0, total: 0 };
          if(!b.name || !l.labor) b.name = l.item.replace(/^\d+\s*-\s*/, '').replace(/\s*labor$/i, '').trim() || b.name;
          b[l.labor ? 'labor' : 'material'] += l.amount; b.total += l.amount;
        });
        Object.values(byCode).forEach(b=>{ ['material','labor','total'].forEach(k=>{ b[k] = Math.round(b[k] * 100) / 100; }); });
        const total = Math.round(lines.reduce((t, l)=>t + l.amount, 0) * 100) / 100;
        /* Cost codes over what the last home of this style built spent on them (same rule as codeFlags() on the pages: >10% and >= $1,000).
           `flagged` remembers which codes were already over, so each code tells people once — when it first goes over. */
        const ref = db.collection('job-costs').doc(houseId);
        const prev = await ref.get();
        const before = new Set(prev.exists && Array.isArray(prev.data().flagged) ? prev.data().flagged : []);
        const target = await profitTarget(jobData[houseId].model, builds, { id: houseId, community: jobData[houseId].community, lot: jobData[houseId].lot, bsmt: homeBsmt(jobData[houseId], byCode) });
        const over = target ? Object.entries(byCode).filter(([code, b])=>{ const u = target.codes[code]; return u && b.total > u.avg * 1.1 && b.total - u.avg >= 1000; }) : [];
        const lotCost = Math.round((Number(h.lotCost) || 0) * 100) / 100;
        await ref.set({ houseId, project: cut(h.project, 80), label: cut(h.label, 120), lines, total, byCode, flagged: over.map(([code])=>code), lotCost,
          importedAt: now, importedBy: who.email || who.uid, source: cut(body.source, 120) });
        const fresh = over.filter(([code])=>!before.has(code));
        if(fresh.length && overWanted.length){
          const text = fresh.map(([code, b])=>{ const u = target.codes[code];
            return `${code} · ${b.name || u.name}: ${mm(b.total)} so far — the last ${target.style} (${u.from}) spent ${mm(u.avg)} (+${mm(b.total - u.avg)}, +${Math.round((b.total / u.avg - 1) * 100)}%)`; }).join('\n');
          await db.collection('notes').add({ houseId, houseLabel: cut(h.label, 120) || cut(h.project, 80), text: (fresh.length === 1 ? 'A cost code went over the usual:\n' : fresh.length + ' cost codes went over the usual:\n') + text,
            by: { uid: '', name: 'Job costing' }, mentions: overWanted, kind: 'costOver', at: now, readBy: {} });
        }
        done.push({ houseId, lines: lines.length, total });
      }
      logger.info('Job costs imported', { by: who.email, homes: done.length, skipped, source: body.source });
      res.json({ done, skipped });
      return;
    }
    /* ---- Cost History: what finished homes actually cost, to set and check budgets against ----
       cost-history/{id} = { comm, lot, model, base (home style), date (finished), sqft, gp (gross profit, 0.26 = 26%), total,
       byCode:{ code:{ name, total, labor? } }, source:'history'|'quickbooks', houseId?, addedAt, addedBy }.
       It starts from the 136 builds in the owner's spreadsheet (functions/cost-history-seed.json — git-excluded, real figures,
       loaded the first time the list is asked for); closed homes are added from Job Costing. */
    if(body.action === 'historyList'){
      const col = db.collection('cost-history');
      let snap = await col.get();
      if(snap.empty){
        let seed = [];
        try{ seed = require('./cost-history-seed.json'); } catch(e){ /* not deployed with the starting list */ }
        for(let i = 0; i < seed.length; i += 400){
          const batch = db.batch();
          seed.slice(i, i + 400).forEach(h=>{ const { id, ...rest } = h; batch.set(col.doc(id), { ...rest, addedAt: new Date().toISOString(), addedBy: 'starting history' }); });
          await batch.commit();
        }
        if(seed.length) snap = await col.get();
      }
      if(BT_SALES){ await applyBtSales(); await addClosedHomes(); await useBtGp(); snap = await col.get(); }
      await addManualHomes().catch(err=>logger.error('Homes from contracts not added', err));
      res.json({ builds: snap.docs.map(d=>{ const b = { id: d.id, ...d.data() }, x = bsmtOf(b); return { ...b, bsmt: x.on, bsmtWhy: x.why }; }) });
      return;
    }
    if(body.action === 'historyAdd'){
      // a home that's closed: its imported costs become a history row (replacing any earlier row for the same home)
      const houseId = typeof body.houseId === 'string' ? body.houseId : '';
      const row = await historyRowFor(houseId, { model: body.model, date: body.date, sqft: body.sqft, gp: body.gp }, who.email || who.uid);
      if(!row){ res.status(404).json({ error: 'house' }); return; }
      await db.collection('jobs').doc(houseId).set({ historyOff: admin.firestore.FieldValue.delete() }, { merge: true });
      res.json({ ok: true, id: 'qb-' + houseId });
      return;
    }
    if(body.action === 'historyBasement'){
      const id = typeof body.id === 'string' ? body.id : '';
      const ref = db.collection('cost-history').doc(id || '-');
      if(!id || !(await ref.get()).exists){ res.status(404).json({ error: 'build' }); return; }
      await ref.update({ bsmtSet: typeof body.value === 'boolean' ? body.value : admin.firestore.FieldValue.delete(), bsmtBy: who.email || who.uid });
      const b = (await ref.get()).data(), x = bsmtOf(b);
      res.json({ bsmt: x.on, bsmtWhy: x.why });
      return;
    }
    if(body.action === 'historyRemove'){
      const id = typeof body.id === 'string' ? body.id : '';
      // only rows added from QuickBooks can be taken out here; the starting history stays put
      if(!/^qb-/.test(id)){ res.status(400).json({ error: 'id' }); return; }
      await db.collection('cost-history').doc(id).delete();
      // taken out on purpose: don't let the morning job put it back
      const hid = id.slice(3), jref = db.collection('jobs').doc(hid);
      if((await jref.get()).exists) await jref.set({ historyOff: true }, { merge: true });
      res.json({ ok: true });
      return;
    }
    /* ---- What a home sold for: job-sales/{houseId} = { price, lines?:[{ bt, title, choice, price }], source:'typed'|'buildertrend'|'hub',
       note, setAt, setBy }. Typed for now (or brought over from BuilderTrend's Job Price Summary); later the hub's own final sale sheet
       will write it. Server-side only like job-costs, so no Firestore rule. */
    if(body.action === 'saleSet'){
      const houseId = typeof body.houseId === 'string' ? body.houseId : '';
      if(!houseId || !(await db.collection('jobs').doc(houseId).get()).exists){ res.status(404).json({ error: 'house' }); return; }
      const ref = db.collection('job-sales').doc(houseId);
      if(body.price === null){ await ref.delete(); res.json({ sale: null }); return; }
      const price = Math.round(Number(body.price) * 100) / 100;
      if(!isFinite(price) || price <= 0 || price > 50000000){ res.status(400).json({ error: 'price' }); return; }
      const cut = (v, n)=>String(v == null ? '' : v).trim().slice(0, n);
      const sale = { price, source: ['typed', 'buildertrend', 'hub'].includes(body.source) ? body.source : 'typed', note: cut(body.note, 200),
        setAt: new Date().toISOString(), setBy: who.email || who.uid };
      if(Array.isArray(body.lines)) sale.lines = body.lines.slice(0, 500).map(l=>({ bt: cut(l.bt, 10), title: cut(l.title, 120), choice: cut(l.choice, 200),
        price: Math.round((Number(l.price) || 0) * 100) / 100 }));
      await ref.set(sale);
      res.json({ sale });
      return;
    }
    if(body.action === 'costsList'){
      await addManualHomes().catch(err=>logger.error('Homes from contracts not added', err));
      await applyBtSales().then(addClosedHomes).then(useBtGp).catch(err=>logger.error('BuilderTrend sale prices / closed homes not applied', err));
      const [snap, sales, jobsSnap, builds] = await Promise.all([db.collection('job-costs').get(), db.collection('job-sales').get(), db.collection('jobs').get(), historyBuilds()]);
      const sold = {}; sales.docs.forEach(d=>{ sold[d.id] = d.data().price; });
      // the usual cost per code for each home's style, so the list can flag codes running over
      const jobData = {}; jobsSnap.docs.forEach(d=>{ jobData[d.id] = d.data(); });
      const targets = {};
      for(const d of snap.docs) targets[d.id] = await profitTarget((jobData[d.id] || {}).model, builds, { id: d.id, ...(jobData[d.id] || {}), bsmt: homeBsmt(jobData[d.id], d.data().byCode) });
      res.json({ sold, targets, overhead: await getOverhead(), homes: snap.docs.map(d=>{ const c = d.data(); return { houseId: d.id, project: c.project, label: c.label, total: c.total, lines: (c.lines || []).length, byCode: c.byCode, lotCost: c.lotCost || 0, importedAt: c.importedAt, importedBy: c.importedBy, source: c.source }; }) });
      return;
    }
    /* ---- Alden stats: who the money goes to, from the invoices imported into Job Costing (job-costs lines). Per vendor: total
       spent, homes, invoices (distinct invoice numbers per home; a line without one counts on its own), lines, and the cost code
       most of it went to. Also the sale prices on file (job-sales), so the page can total what's contracted. */
    if(body.action === 'vendorStats'){
      const [costs, sales] = await Promise.all([db.collection('job-costs').get(), db.collection('job-sales').get()]);
      const v = {};
      costs.docs.forEach(d=>{ (d.data().lines || []).forEach((l, i)=>{
        const name = String(l.vendor || '').trim() || '(no vendor named)';
        const x = v[name] = v[name] || { name, total:0, homes:{}, invoices:{}, lines:0, codes:{} };
        const amt = Number(l.amount) || 0;
        x.total += amt; x.homes[d.id] = 1; x.lines++;
        x.invoices[d.id + '|' + (String(l.num || '').trim() || '#' + i)] = 1;
        const code = (String(l.item || '').match(/^(\d{1,3})\s*-\s*([^]*?)(\s+labor)?$/i) || []);
        const key = code[1] ? code[1] + ' · ' + code[2].trim() : (l.item || 'No code');
        x.codes[key] = (x.codes[key] || 0) + amt;
      }); });
      const vendors = Object.values(v).map(x=>{ const top = Object.entries(x.codes).sort((a, b)=>b[1] - a[1])[0] || ['', 0];
        return { name: x.name, total: Math.round(x.total * 100) / 100, homes: Object.keys(x.homes).length, invoices: Object.keys(x.invoices).length, lines: x.lines, topCode: top[0] }; })
        .sort((a, b)=>b.total - a.total);
      const sold = {}; sales.docs.forEach(d=>{ const p = d.data().price; if(p > 0) sold[d.id] = p; });
      res.json({ homes: costs.size, vendors: vendors.slice(0, 150), vendorCount: vendors.length, sold });
      return;
    }
    if(body.action === 'costSettings'){
      if(body.overhead !== undefined){
        const v = Math.round(Number(body.overhead) * 100) / 100;
        if(!isFinite(v) || v < 0 || v > 1000000){ res.status(400).json({ error: 'overhead' }); return; }
        await db.collection('settings').doc('job-costing').set({ overhead: v, updatedAt: new Date().toISOString(), updatedBy: who.email || who.uid }, { merge: true });
      }
      res.json({ overhead: await getOverhead() });
      return;
    }
    /* SCANNED INVOICES ON A HOME (owner, 2026-10-29): an invoice from the Invoices app shows on a home only once QuickBooks has it —
       a QuickBooks line on this home (job-costs lines) with the same invoice number (Num) from the same vendor. Worked out each time the
       home is opened, so a scan read after the QuickBooks import still matches. */
    if(body.action === 'costsInvoices'){
      const id = typeof body.houseId === 'string' ? body.houseId : '';
      if(!id){ res.status(400).json({ error: 'house' }); return; }
      const costDoc = await db.collection('job-costs').doc(id).get();
      const lines = costDoc.exists ? (costDoc.data().lines || []).filter(l=>l.num) : [];
      if(!lines.length){ res.json({ invoices: [], qb: costDoc.exists }); return; }
      const normNum = v=>String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/^0+/, '');
      const words = v=>new Set(invKey(v).split(' ').filter(w=>w.length > 2));
      const sameVendor = (a, b)=>{ const A = words(a), B = words(b); if(!A.size || !B.size) return true; for(const w of A) if(B.has(w)) return true; return false; };
      const byNum = {};
      (await db.collection('invoices').get()).docs.forEach(d=>{ const x = d.data(), k = normNum(x.number); if(k) (byNum[k] = byNum[k] || []).push({ id: d.id, ...x }); });
      const found = {};
      lines.forEach(l=>{
        const hit = (byNum[normNum(l.num)] || []).find(x=>sameVendor(l.vendor, x.vendor));
        if(!hit) return;
        const f = found[hit.id] = found[hit.id] || { id: hit.id, vendor: hit.vendor || l.vendor || '', number: hit.number || l.num, date: hit.date || l.date || '', total: hit.total || 0,
          url: hit.stampUrl || hit.url || '', status: hit.status || '', amount: 0, codes: [] };
        f.amount = Math.round((f.amount + (Number(l.amount) || 0)) * 100) / 100;
        if(l.code && !f.codes.includes(l.code)) f.codes.push(l.code);
      });
      res.json({ qb: true, invoices: Object.values(found).sort((a, b)=>String(b.date).localeCompare(String(a.date))) });
      return;
    }
    if(body.action === 'costsGet'){
      const id = typeof body.houseId === 'string' ? body.houseId : '';
      if(!id){ res.status(400).json({ error: 'house' }); return; }
      const [doc, saleDoc, jobDoc] = await Promise.all([db.collection('job-costs').doc(id).get(), db.collection('job-sales').doc(id).get(), db.collection('jobs').doc(id).get()]);
      res.json({ costs: doc.exists ? doc.data() : null, sale: saleDoc.exists ? saleDoc.data() : null, overhead: await getOverhead(),
        target: await profitTarget(jobDoc.exists ? jobDoc.data().model : '', null, { id, ...(jobDoc.exists ? jobDoc.data() : {}), bsmt: homeBsmt(jobDoc.exists ? jobDoc.data() : null, doc.exists ? doc.data().byCode : null) }) });
      return;
    }
    res.status(400).json({ error: 'action' });
  } catch(err){
    logger.error('hubApi failed', err);
    res.status(500).json({ error: 'server' });
  }
});

/* ============================================================
   hubAssistant — "press the button and say it".

   A staff member speaks or types a request on the hub ("add a note to AP 40 saying
   drywall is complete and tag Chase"). The words come here, and Claude works out what
   they mean using the list of homes and the team.

   Two rules keep it safe:
   • Claude can only do the handful of things defined below. Looking things up happens
     straight away. Anything that CHANGES something is not done here — it is handed back
     to the hub as a proposal, shown to the person with Confirm / Cancel.
   • Only when they press Confirm does the hub call back with action "run", and the
     change is saved under that person's name.

   Switched on with ENABLE_ASSISTANT=1 in functions/.env once the ANTHROPIC_API_KEY
   secret exists (same idea as ENABLE_EMAIL).
   ============================================================ */
const ASSISTANT_ON = process.env.ENABLE_ASSISTANT === '1';
const ANTHROPIC_API_KEY = ASSISTANT_ON ? defineSecret('ANTHROPIC_API_KEY') : null;
const ASSISTANT_MODEL = 'claude-opus-5-5';
/* WORKLOAD IDENTITY (owner, 2026-12-16, after the API key was switched off twice): instead of a stored sk-ant- key, the server proves who
   it is with a Google-signed identity token (from the metadata server, audience api.anthropic.com, format=full so it carries the
   service account's email) and the SDK swaps it for a short-lived Anthropic token (POST /v1/oauth/token, federation rule in the
   Claude Console → Workload identity, matching the functions' service account by sub + email). Switched on by
   ANTHROPIC_FEDERATION_RULE_ID + ANTHROPIC_ORGANIZATION_ID (+ optional ANTHROPIC_SERVICE_ACCOUNT_ID / ANTHROPIC_WORKSPACE_ID) in the
   git-excluded functions/.env.alden-homes-hub; without them the ANTHROPIC_API_KEY secret is used as before. apiKey / authToken are
   passed as null on purpose: the secret is also an environment variable, and a key would otherwise win over the federation. */
const WIF = { rule:process.env.ANTHROPIC_FEDERATION_RULE_ID || '', org:process.env.ANTHROPIC_ORGANIZATION_ID || '',
  sa:process.env.ANTHROPIC_SERVICE_ACCOUNT_ID || '', ws:process.env.ANTHROPIC_WORKSPACE_ID || '' };
const GOOGLE_ID_TOKEN_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=https://api.anthropic.com&format=full';
function aiClient(){
  const sdk = require('@anthropic-ai/sdk');
  const Anthropic = sdk.Anthropic || sdk.default || sdk;
  if(WIF.rule && WIF.org){
    const { oidcFederationProvider } = require('@anthropic-ai/sdk/lib/credentials/oidc-federation');
    return new Anthropic({ apiKey:null, authToken:null, credentials:oidcFederationProvider({
      identityTokenProvider: async ()=>{
        const r = await fetch(GOOGLE_ID_TOKEN_URL, { headers:{ 'Metadata-Flavor':'Google' } });
        if(!r.ok) throw new Error('Google identity token: ' + r.status);
        return (await r.text()).trim();
      },
      federationRuleId:WIF.rule, organizationId:WIF.org,
      ...(WIF.sa ? { serviceAccountId:WIF.sa } : {}), ...(WIF.ws ? { workspaceId:WIF.ws } : {}),
      baseURL:'https://api.anthropic.com', fetch }) });
  }
  return new Anthropic({ apiKey:ANTHROPIC_API_KEY.value().trim() });
}

// Which home a service request is about — the same rules as service.html and house.html.
function addrKey(a){
  const m = String(a || '').toLowerCase().replace(/[.,#]/g, ' ').match(/(\d+)\s+([a-z0-9]+)/);
  return m ? m[1] + ' ' + m[2] : '';
}
function lotKey(l){ return String(l == null ? '' : l).toLowerCase().replace(/lot|#|\s/g, ''); }
function homeForRequest(r, jobs){
  if(r.houseId) return jobs.find(j=>j.id === r.houseId) || null;
  const a = addrKey(r.address), lot = lotKey(r.lot);
  const byAddr = a ? jobs.filter(j=>addrKey(j.address) === a) : [];
  if(byAddr.length === 1) return byAddr[0];
  const byLot = lot ? jobs.filter(j=>lotKey(j.lot) === lot) : [];
  if(byAddr.length > 1){ const both = byAddr.filter(j=>byLot.includes(j)); return both.length === 1 ? both[0] : null; }
  return byLot.length === 1 ? byLot[0] : null;
}
function jobLabel(j){ return [j.community, j.lot ? 'Lot ' + j.lot : '', j.client].filter(Boolean).join(' · ') || 'Unnamed home'; }

const str = { type: 'string' };
const ASSISTANT_TOOLS = [
  { name: 'get_home', strict: true,
    description: 'Look up everything about one home: its dates, its build schedule (each job, its dates, the vendor, whether they approved, whether it is done), open punch list items, recent notes and service requests. Use it before answering a question about a specific home.',
    input_schema: { type: 'object', properties: { home_id: { ...str, description: 'The id of the home, from the list of homes.' } }, required: ['home_id'], additionalProperties: false } },
  { name: 'list_punch_items', strict: true,
    description: 'List the open punch list items (to-dos for the in-house crew) across every home, with each item\'s id, text, home and who it is for.',
    input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false } },
  { name: 'list_service_requests', strict: true,
    description: 'List service requests from homeowners. "open" = new and in progress; "all" also includes completed ones.',
    input_schema: { type: 'object', properties: { which: { type: 'string', enum: ['open', 'all'] } }, required: ['which'], additionalProperties: false } },
  { name: 'add_note', strict: true,
    description: 'Propose adding a note to a home. It is shown to the user to confirm; it is not saved until they do.',
    input_schema: { type: 'object', properties: {
      home_id: { ...str, description: 'The id of the home the note is about.' },
      text: { ...str, description: 'The note, as a clean sentence. Do not include @names — list people in notify_user_ids instead.' },
      notify_user_ids: { type: 'array', items: str, description: 'uids of team members to tag and notify. Empty if nobody was named.' },
    }, required: ['home_id', 'text', 'notify_user_ids'], additionalProperties: false } },
  { name: 'add_punch_item', strict: true,
    description: 'Propose adding an item to the punch list. It is shown to the user to confirm; it is not saved until they do.',
    input_schema: { type: 'object', properties: {
      text: { ...str, description: 'What needs doing, short and clear.' },
      home_id: { ...str, description: 'The id of the home it is for, or an empty string if it is not about a particular home.' },
      assign_user_ids: { type: 'array', items: str, description: 'uids of the team members it is for. Empty if nobody was named.' },
      due_date: { ...str, description: 'The date it needs to be done by, as YYYY-MM-DD, worked out from today\'s date if they said something like "by Friday". An empty string if no date was mentioned.' },
      high_priority: { type: 'boolean', description: 'True only if they said it is high priority, urgent, or similar.' },
      photo_clip: { type: 'integer', description: 'Only for a walk-through: the number of the clip in which they were talking about this item, so the picture from that moment is attached. 0 for anything that is not from a walk-through.' },
    }, required: ['text', 'home_id', 'assign_user_ids', 'due_date', 'high_priority', 'photo_clip'], additionalProperties: false } },
  { name: 'add_service_request', strict: true,
    description: 'Propose adding a homeowner service request (a warranty / repair request) to the Service Center, for example when someone says a buyer called about a problem. Pick the home from the list (finished homes are usually the ones with service requests); the buyer\'s name, phone, email and address are filled in from that home. Shown to the user to confirm.',
    input_schema: { type: 'object', properties: {
      home_id: { ...str, description: 'The id of the home the request is for, or an empty string if the home is not in the hub.' },
      description: { ...str, description: 'What is wrong, in plain words, as the homeowner would put it. When there are several problems, one short line per problem, each starting with "• ". Anything that is not a problem (best time to call, how to get in, a question) goes on its own line after them, starting with "Note: ".' },
      name: { ...str, description: 'Who is asking, only if it is NOT the buyer on file for that home (or the home is not in the hub). Otherwise an empty string.' },
      phone: { ...str, description: 'A phone number they gave, only if it differs from the one on file. Otherwise an empty string.' },
      email: { ...str, description: 'An email address they gave, only if it differs from the one on file. Otherwise an empty string.' },
      address: { ...str, description: 'Only when the home is not in the hub: the street address they gave. Otherwise an empty string.' },
    }, required: ['home_id', 'description', 'name', 'phone', 'email', 'address'], additionalProperties: false } },
  { name: 'complete_punch_item', strict: true,
    description: 'Propose checking an item off the punch list. Find the item id with list_punch_items or get_home first. Shown to the user to confirm.',
    input_schema: { type: 'object', properties: { item_id: { ...str, description: 'The id of the punch list item.' } }, required: ['item_id'], additionalProperties: false } },
];
/* ALL OF THE HUB, READ ONLY (owner, 2026-10-29: "find old invoices and pull them up… access to everything in the hub so you can ask it to
   generate statistics"). find_invoices looks invoices up directly; show_links puts buttons under the answer (an invoice, a home);
   hub_data hands a whole collection to Claude's own Python (code execution, programmatic tool calling) so totals, averages and
   counts are worked out by code, not guessed. Private chats are never readable; link codes / tokens / signatures are stripped. */
const HUB_DATA_GUIDE = {
  'jobs': 'homes: community (AP, CL, MM…), lot, client (buyer), address, model, settle (settlement date; past = finished), fndn, walk, move, sqft, basement',
  'build-schedules': 'doc id = home id: tasks [{ title, start, end, done, subIds, confirm{subId: confirmed|declined} }], sentAt, history',
  'subs': 'vendors: name, trade, email, phone',
  'notes': 'notes on homes and punch list items (todo:true, done, due, priority), houseId, houseLabel, text, by{name}, at, kind',
  'service-requests': 'homeowner service requests: name, address, lot, houseId, description, status (sent = complete), submittedAt, completedAt, vendorName, items',
  'change-orders': 'change orders: houseId, title, items/prices, status, decided dates',
  'invoices': 'vendor invoices read from scans: vendor, number, date, total, status (review | ready | entered), splits [{ houseId, houseLabel, code, labor, amount }], lines [{ item, sku, date, qty, unit, unitPrice, amount }], note, poJob, shipTo, batchId, pages, createdAt, checkedBy, enteredBy/At',
  'invoice-batches': 'uploaded scans: name, at, by, pages, status',
  'job-costs': 'doc id = home id: QuickBooks costs — byCode { code: { name, material, labor, total } }, lines [{ vendor, date, num, code, amount, memo }], lotCost, importedAt',
  'job-sales': 'doc id = home id: sale price, lines, source',
  'cost-history': 'finished builds: comm, lot, model, sqft, year/settle, total, byCode costs, gp (gross profit %), sale, bsmt',
  'orders': 'material orders on the production schedule',
  'open-slots': 'open start dates', 'available-lots': 'lots for sale',
  'selection-sheets': 'buyers\' selection/pricing sheets: name, stage, houseId, sheet (JSON text with answers and prices)',
  'schedule-templates': 'schedule templates', 'schedule-tasks': 'master list of schedule jobs',
  'house-files': 'plans and photos on homes: houseId, kind (plan | photo), name, folder, at', 'sales-packets': 'sales packets',
};
const HUB_HIDE = /token|linkkey|^key$|signature|password|secret|^k$/i;
function hubClean(v, depth){
  if(typeof v === 'string') return v.length > 4000 && /^data:|^[A-Za-z0-9+/=]{4000}/.test(v) ? '[file data]' : v;
  if(Array.isArray(v)) return v.map(x=>hubClean(x, depth + 1));
  if(v && typeof v === 'object'){
    if(typeof v.toDate === 'function') return v.toDate().toISOString();
    const o = {}; for(const [k, x] of Object.entries(v)) if(!HUB_HIDE.test(k)) o[k] = hubClean(x, depth + 1); return o;
  }
  return v;
}
ASSISTANT_TOOLS.push(
  { name: 'find_invoices', strict: true,
    description: 'Find vendor invoices (from the Invoices app), old or new. Every filter is optional: use an empty string / 0 for "any". Returns up to 40 newest matches with their id, vendor, invoice number, date, total, homes, cost codes, status and where they are in the scan. To let the person open one, call show_links with its id.',
    input_schema: { type: 'object', properties: {
      text: { ...str, description: 'Words to look for in the vendor, invoice number, home, PO / job, ship-to, note or item lines ("" = any).' },
      home_id: { ...str, description: 'Only invoices with a part for this home id ("" = any).' },
      from: { ...str, description: 'Invoice date on or after, YYYY-MM-DD ("" = any).' },
      to: { ...str, description: 'Invoice date on or before, YYYY-MM-DD ("" = any).' },
      status: { type: 'string', enum: ['any', 'review', 'ready', 'entered'] },
      min_total: { type: 'number', description: '0 = any' }, max_total: { type: 'number', description: '0 = any' },
    }, required: ['text', 'home_id', 'from', 'to', 'status', 'min_total', 'max_total'], additionalProperties: false } },
  { name: 'show_links', strict: true,
    description: 'Put buttons under your answer that open things in the hub: an invoice (with its PDF) or a home\'s page. Use it whenever you mention specific invoices or homes the person may want to open. Up to 12.',
    input_schema: { type: 'object', properties: { links: { type: 'array', items: { type: 'object', properties: {
      kind: { type: 'string', enum: ['invoice', 'home'] }, id: str, label: { ...str, description: 'Short button text, e.g. "Furnace Hills #1943 · $19,953.87" or "AP Lot 423".' },
    }, required: ['kind', 'id', 'label'], additionalProperties: false } } }, required: ['links'], additionalProperties: false } },
  { name: 'hub_data',
    description: 'Read a whole collection of the hub\'s records, as a JSON list of objects (each with its "id"), FOR USE FROM YOUR PYTHON CODE: call it inside code execution, e.g. rows = json.loads(await hub_data({"collection": "invoices"})), then filter, total, average and count in Python and print only the result. Use it for statistics, totals, comparisons and any question the other tools can\'t answer. Collections: ' + Object.entries(HUB_DATA_GUIDE).map(([k, v])=>k + ' (' + v + ')').join('; ') + '. Dates are text YYYY-MM-DD or ISO times. Money is in dollars.',
    input_schema: { type: 'object', properties: { collection: { type: 'string', enum: Object.keys(HUB_DATA_GUIDE) } }, required: ['collection'], additionalProperties: false },
    allowed_callers: ['code_execution_20260120'] },
  { type: 'code_execution_20260120', name: 'code_execution' },
);
// not offered to a login without full access (invoices, costs, service requests, reading whole collections)
const ASSISTANT_NEEDS = { find_invoices: 'invoices', hub_data: '', code_execution: '', list_service_requests: 'service', add_service_request: 'service' };   // '' = only a login that opens everything
const assistantMay = (name, access)=>access.full || !(name in ASSISTANT_NEEDS) || (!!ASSISTANT_NEEDS[name] && access.can(ASSISTANT_NEEDS[name]));
const NO_ACCESS_TEXT = 'This person\'s login does not open every part of the hub. If they ask for something you have no tool for (such as costs, invoices or service requests), say politely that it isn\'t part of their login; James, Chase, Bill, Ellyce or Blake can look it up.';
const ASSISTANT_WRITES = ['add_note', 'add_punch_item', 'complete_punch_item', 'add_service_request'];

const ASSISTANT_RULES = `You are the assistant built into the Alden Homes Hub, the internal tool the office staff of a home builder use to run their jobs. People press a button and speak, so what you receive is speech turned into text. Expect slips: lot numbers and names can come through slightly wrong ("a p forty", "AP40", "lot fourty"), and a first name may be spelled differently from the team list.

Finding the home: match what was said against the list of homes below by community code and lot number, by the buyer's name, or by the address. "AP 40" means community AP, lot 40. If exactly one home fits, use it. If two fit equally well, or nothing fits, ask which home they mean and offer the closest ones — a note saved to the wrong home is worse than a quick question.

Finding the person: match first names against the team list. If a name could be two people, ask.

Changing things: you cannot save anything yourself. Calling add_note, add_punch_item, complete_punch_item or add_service_request puts the action on the person's screen with Confirm and Cancel buttons, and it only happens if they press Confirm. So when the request is clear, call the tool straight away rather than asking "shall I?" first, then tell them in one short sentence what is waiting for them to confirm. Never say something was saved or done.

Wording: for a note or a punch list item, write what the person said as a clean sentence — capital letter, full stop, obvious speech-to-text slips fixed — without adding anything they didn't say. Leave the people out of the text; they go in the list of ids and the hub adds the tags.

Questions: answer from the lists below, or look the home up with get_home when the answer needs its schedule, notes, punch list or service history. If the information isn't there, say so plainly.

How to answer: the reader is office staff reading on a phone, not a technical person. Keep it to a sentence or two in plain words, no formatting symbols, with dates written like "Tue, Oct 20". Refer to homes the way the staff do ("AP Lot 40, Smith"), never by id.

Walk-throughs: sometimes the message is the transcript of someone walking through a home with their phone camera, talking about what they see. It arrives cut into short numbered clips of a few seconds each ("[1] ...", "[2] ..."), and the hub kept pictures from the camera all the way through with the time of each, so a clip number tells it which moment to take the picture from. Turn it into punch list items: one add_punch_item call for each separate thing that needs doing, worded as a short clear instruction that would make sense to someone who was not there (say which room or spot if they did). Set photo_clip to the clip in which they name or describe the thing itself, because that is when the camera is on it. That is often a clip or two after they start leading up to it ("okay, next, over here...") and before they move on, so pick the clip with the telling words ("this outlet cover", "the paint by the door"), not the lead-in. Leave out chatter and anything that is only a remark, and never add an item they did not ask for. If they named who should do something, assign it; otherwise leave it unassigned. Make all the calls in one go, then say in one sentence how many items are waiting to be confirmed. If the transcript does not make clear which home it is and none is open on their screen, ask which home before proposing anything.

Records and statistics: you can read everything in the hub. find_invoices finds invoices (then show_links so they can open them — always offer the buttons for invoices or homes you name). For numbers — totals, averages, counts, "how much did we spend with X this year", "average cost of a Percy", "which vendor declines most" — write Python in code execution that calls hub_data for the collections it needs and computes the answer; never add up figures in your head. Give the answer in plain words with the key numbers; a short list is fine when there are several items.

Photos: a message can come with a photo. Often it is a homeowner's handwritten service request on Alden's paper form (or a letter, note or email print-out asking for repairs). Then read it carefully, handwriting included, and call add_service_request once: find the home from the lot number, address or name written on it (lots and house numbers are often written loosely; check against the homes list), and write the description as a clean list — one "• " line per separate problem, in plain words close to the homeowner's own, spelling fixed, each line making sense on its own (say which room or spot when they did). Put anything that is not a problem (best time to reach them, how to get in, pets, a question) on "Note: " lines after the list. Use name / phone / email only when what is written differs from the home on file. If a word can't be read, write your best guess with "(?)" after it rather than leaving the problem out. If the home can't be worked out and none is on their screen, ask which home before proposing. If the photo is of something else (a problem in a house, a receipt), just do what they ask with it.
If they ask for something you have no way to do — moving schedule dates, emailing a sub, changing a service request — say you can't do that from here yet, and mention where in the hub it's done if you know (Construction Schedules, Service Center, Punch List, Admin Settings).`;

// Everything the assistant is told up front: who is asking, the team, and every home.
async function assistantContext(who, page){
  const [jobsSnap, list] = await Promise.all([db.collection('jobs').get(), admin.auth().listUsers(1000)]);
  const today = todayIso();
  const jobs = jobsSnap.docs.map(d=>({ id: d.id, ...d.data() }));
  const staff = list.users.filter(u=>u.email && !u.disabled).map(u=>({ uid: u.uid, name: staffName(u), email: u.email }));
  const me = staff.find(s=>s.uid === who.uid) || { uid: who.uid, name: String(who.email || '').split('@')[0] || 'Someone', email: who.email || '' };
  const homeLine = j=>[
    `id=${j.id}`, j.community || '?', j.lot ? `Lot ${j.lot}` : 'no lot', j.client || 'no buyer name', j.address || 'no address', j.model || '',
    j.settle ? (j.settle < today ? `settled ${j.settle}` : `settles ${j.settle}`) : 'no settlement date',
  ].filter(Boolean).join(' | ');
  const active = jobs.filter(j=>!j.settle || j.settle >= today), finished = jobs.filter(j=>j.settle && j.settle < today);
  const onHome = page && typeof page.homeId === 'string' && page.homeId ? jobs.find(j=>j.id === page.homeId) || null : null;
  const facts = [
    `Today is ${niceDate(today)}, ${today}.`,
    `The person speaking is ${me.name} (uid ${me.uid}). "Me", "myself" or "I" means them.`,
    // the assistant is on every page; on a home's page they can just say "here"
    onHome ? `They have the home ${jobLabel(onHome)} (id=${onHome.id}) open on their screen right now. "Here", "this home", "this house" or "this job" means that home, and if they don't name a home at all, assume they mean it.`
           : 'They do not have a particular home open on their screen, so they need to say which home they mean.',
    '', 'The team (name, uid):', ...staff.map(s=>`- ${s.name} | ${s.uid}`),
    '', `Homes being built (${active.length}):`, ...active.map(j=>'- ' + homeLine(j)),
    '', `Finished homes (${finished.length}):`, ...finished.map(j=>'- ' + homeLine(j)),
  ].join('\n');
  return { jobs, staff, me, today, facts };
}

// The look-ups the assistant can run by itself. Each returns plain text for it to read.
async function assistantLookup(name, input, ctx){
  if(!assistantMay(name, ctx.access)) return NO_ACCESS_TEXT;
  if(name === 'get_home'){
    const job = ctx.jobs.find(j=>j.id === input.home_id);
    if(!job) return 'There is no home with that id. Use an id from the list of homes.';
    const [schedDoc, notesSnap, reqSnap, subsSnap] = await Promise.all([
      db.collection('build-schedules').doc(job.id).get(),
      db.collection('notes').where('houseId', '==', job.id).get(),
      db.collection('service-requests').get(),
      db.collection('subs').get(),
    ]);
    const subName = {}; subsSnap.forEach(d=>{ subName[d.id] = d.data().name || 'Unnamed vendor'; });
    const notes = notesSnap.docs.map(d=>({ id: d.id, ...d.data() })).sort((a, b)=>(b.at || '').localeCompare(a.at || ''));
    const sched = schedDoc.exists ? schedDoc.data() : null;
    return JSON.stringify({
      home: jobLabel(job), address: job.address || '', model: job.model || '', buyer_phone: job.phone || '', buyer_email: job.email || '',
      dates: { foundation: job.fndn || '', walk_through: job.walk || '', move_in: job.move || '', settlement: job.settle || '' },
      schedule: !sched ? 'No build schedule yet.' : {
        sent_to_subs: !!sched.sentAt, projected_finish: sched.projectedEnd || '',
        jobs: (sched.tasks || []).filter(t=>t.start).map(t=>({
          job: t.title || '', start: t.start, end: t.end, done: !!t.done,
          vendors: (t.subIds || []).map(id=>`${subName[id] || 'Removed vendor'} (${({ confirmed: 'approved', declined: 'declined' })[(t.confirm || {})[id]] || 'no answer yet'})`),
        })),
      },
      open_punch_items: notes.filter(n=>n.todo && !n.done).map(n=>({ item_id: n.id, text: n.text || '', for: n.mentionNames || [], needed_by: n.due || '', high_priority: n.priority === 'high' })),
      recent_notes: notes.filter(n=>!n.todo).slice(0, 10).map(n=>({ when: (n.at || '').slice(0, 10), by: (n.by && n.by.name) || '', text: n.text || '' })),
      service_requests: !ctx.access.can('service') ? 'Not part of this person\'s login.' : reqSnap.docs.map(d=>d.data()).filter(r=>{ const h = homeForRequest(r, ctx.jobs); return h && h.id === job.id; })
        .map(r=>({ submitted: (r.submittedAt || '').slice(0, 10), status: r.status === 'sent' ? 'complete' : (r.status || 'new'), assigned_to: r.vendorName || '', description: r.description || '' })),
    });
  }
  if(name === 'hub_data'){
    const c = String(input.collection || '');
    if(!HUB_DATA_GUIDE[c]) return 'Unknown collection. Use one of: ' + Object.keys(HUB_DATA_GUIDE).join(', ');
    const snap = await db.collection(c).get();
    return JSON.stringify(snap.docs.map(d=>({ id: d.id, ...hubClean(d.data(), 0) })));
  }
  if(name === 'find_invoices'){
    const snap = await db.collection('invoices').get(), q = String(input.text || '').trim().toLowerCase();
    const words = q.split(/\s+/).filter(Boolean);
    const rows = snap.docs.map(d=>({ id: d.id, ...d.data() })).filter(x=>{
      if(input.status && input.status !== 'any' && x.status !== input.status) return false;
      if(input.home_id && !(x.splits || []).some(s=>s.houseId === input.home_id)) return false;
      if(input.from && (x.date || '') < input.from) return false;
      if(input.to && (!x.date || x.date > input.to)) return false;
      if(input.min_total && (Number(x.total) || 0) < input.min_total) return false;
      if(input.max_total && (Number(x.total) || 0) > input.max_total) return false;
      if(!words.length) return true;
      const hay = [x.vendor, x.number, x.poJob, x.shipTo, x.note, ...(x.splits || []).map(s=>s.houseLabel + ' ' + s.code + ' ' + (INV_CODES[s.code] || '')), ...(x.lines || []).map(l=>l.item + ' ' + l.sku)].join(' ').toLowerCase();
      return words.every(w=>hay.includes(w));
    }).sort((a, b)=>String(b.date || b.createdAt || '').localeCompare(String(a.date || a.createdAt || '')));
    return JSON.stringify({ found: rows.length, showing: Math.min(rows.length, 40), invoices: rows.slice(0, 40).map(x=>({ id: x.id, vendor: x.vendor || '', number: x.number || '', date: x.date || '', total: x.total || 0,
      status: x.status, parts: (x.splits || []).map(s=>({ home: s.houseLabel || '', code: s.code ? s.code + ' ' + (INV_CODES[s.code] || '') : '', amount: s.amount })), note: x.note || '', scan_pages: x.pages || [] })) });
  }
  if(name === 'show_links'){
    const links = (Array.isArray(input.links) ? input.links : []).slice(0, 12).map(l=>({ kind: l.kind === 'home' ? 'home' : 'invoice', id: String(l.id || '').slice(0, 60), label: cleanText(l.label, 80) || 'Open' })).filter(l=>/^[\w-]+$/.test(l.id));
    ctx.links = [...(ctx.links || []), ...links].slice(0, 12);
    return 'The buttons are on the person\'s screen under your answer.';
  }
  if(name === 'list_punch_items'){
    const snap = await db.collection('notes').where('todo', '==', true).get();
    const open = snap.docs.map(d=>({ id: d.id, ...d.data() })).filter(n=>!n.done);
    return JSON.stringify(open.map(n=>({ item_id: n.id, text: n.text || '', home: n.houseId ? (n.houseLabel || '') : 'General (no home)', for: n.mentionNames || [], added: (n.at || '').slice(0, 10), needed_by: n.due || '', high_priority: n.priority === 'high' })));
  }
  if(name === 'list_service_requests'){
    const snap = await db.collection('service-requests').get();
    const rows = snap.docs.map(d=>d.data()).filter(r=>input.which === 'all' || r.status !== 'sent');
    return JSON.stringify(rows.map(r=>{ const h = homeForRequest(r, ctx.jobs); return {
      name: r.name || '', address: r.address || '', lot: r.lot || '', home: h ? jobLabel(h) : '', submitted: (r.submittedAt || '').slice(0, 10),
      status: r.status === 'sent' ? 'complete' : (r.status || 'new'), assigned_to: r.vendorName || '', description: r.description || '' }; }));
  }
  return 'Unknown tool.';
}

// Check a proposed change against the real data, and describe it in words for the Confirm box.
// Returns { action, summary } or { error } (the error is read back to the assistant).
async function assistantCheck(name, input, ctx){
  const people = ids=>[...new Set(Array.isArray(ids) ? ids : [])].map(uid=>ctx.staff.find(s=>s.uid === uid));
  if(name === 'add_note'){
    const job = ctx.jobs.find(j=>j.id === input.home_id);
    const text = cleanText(input.text, 2000);
    const who = people(input.notify_user_ids);
    if(!job) return { error: 'There is no home with that id.' };
    if(!text) return { error: 'The note has no text.' };
    if(who.includes(undefined)) return { error: 'One of those uids is not on the team list.' };
    return { action: { type: 'add_note', homeId: job.id, text, notify: who.map(s=>s.uid) },
      summary: { title: `Add a note to ${jobLabel(job)}`, text, people: who.length ? 'Notify ' + who.map(s=>s.name).join(', ') : '' } };
  }
  if(name === 'add_punch_item'){
    const job = input.home_id ? ctx.jobs.find(j=>j.id === input.home_id) : null;
    const text = cleanText(input.text, 500);
    const who = people(input.assign_user_ids);
    if(input.home_id && !job) return { error: 'There is no home with that id. Use an empty string for no home.' };
    if(!text) return { error: 'The item has no text.' };
    if(who.includes(undefined)) return { error: 'One of those uids is not on the team list.' };
    const due = typeof input.due_date === 'string' ? input.due_date.trim() : '';
    if(due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) return { error: 'due_date must be YYYY-MM-DD, or an empty string for no date.' };
    const high = input.high_priority === true;
    // from a walk-through: which clip's picture goes with it (the hub holds the pictures until Confirm)
    const clip = Number.isInteger(input.photo_clip) && input.photo_clip > 0 && input.photo_clip <= 300 ? input.photo_clip : 0;
    return { action: { type: 'add_punch_item', homeId: job ? job.id : '', text, assign: who.map(s=>s.uid), due, high, ...(clip ? { clip } : {}) },
      summary: { title: `Add to the punch list${job ? ' for ' + jobLabel(job) : ''}`, text,
        people: [who.length ? 'For ' + who.map(s=>s.name).join(', ') : '', due ? 'Needed by ' + niceDate(due) : '', high ? 'High priority' : ''].filter(Boolean).join(' · ') } };
  }
  if(name === 'add_service_request'){
    const job = input.home_id ? ctx.jobs.find(j=>j.id === input.home_id) : null;
    if(input.home_id && !job) return { error: 'There is no home with that id. Use an empty string if the home is not in the hub.' };
    const description = cleanText(input.description, 3000);
    if(!description) return { error: 'The request needs a description of the problem.' };
    const name = cleanText(input.name, 120) || (job && job.client) || '';
    const phone = cleanText(input.phone, 40) || (job && job.phone) || '';
    const email = cleanText(input.email, 120) || (job && job.email) || '';
    const address = (job && job.address) || cleanText(input.address, 200);
    if(!name) return { error: 'Ask who the request is from (no buyer is on file for that home).' };
    if(!address) return { error: 'Ask for the address (the home is not in the hub, or has no address on file).' };
    return { action: { type: 'add_service_request', homeId: job ? job.id : '', description, name, phone, email, address },
      summary: { title: `New service request${job ? ' for ' + jobLabel(job) : ''}`, text: description,
        people: [name, phone, email, job ? '' : address].filter(Boolean).join(' · ') } };
  }
  if(name === 'complete_punch_item'){
    const doc = typeof input.item_id === 'string' && input.item_id ? await db.collection('notes').doc(input.item_id).get() : null;
    if(!doc || !doc.exists || !doc.data().todo) return { error: 'There is no punch list item with that id.' };
    if(doc.data().done) return { error: 'That item is already checked off.' };
    return { action: { type: 'complete_punch_item', itemId: doc.id },
      summary: { title: 'Check off the punch list', text: doc.data().text || '', people: doc.data().houseId ? (doc.data().houseLabel || '') : '' } };
  }
  return { error: 'Unknown tool.' };
}

// Carry out a change the person confirmed. Checked again here, since it arrives from the browser.
async function assistantRun(action, ctx){
  const now = new Date().toISOString();
  const by = { uid: ctx.me.uid, name: ctx.me.name, email: ctx.me.email, via: 'assistant' };
  const named = ids=>ids.map(uid=>ctx.staff.find(s=>s.uid === uid).name);
  if(action.type === 'add_note'){
    const ok = await assistantCheck('add_note', { home_id: action.homeId, text: action.text, notify_user_ids: action.notify }, ctx);
    if(ok.error) return ok.error;
    const a = ok.action, job = ctx.jobs.find(j=>j.id === a.homeId);
    // the tags go on the end of the text, the way they'd appear if it had been typed on the home's page
    const tags = named(a.notify).map(n=>'@' + n).join(' ');
    await db.collection('notes').add({
      houseId: job.id, houseLabel: jobLabel(job), text: a.text + (tags ? ' ' + tags : ''),
      mentions: a.notify.filter(uid=>uid !== ctx.me.uid), mentionNames: named(a.notify.filter(uid=>uid !== ctx.me.uid)), by, at: now, readBy: {},
    });
    return '';
  }
  if(action.type === 'add_punch_item'){
    const ok = await assistantCheck('add_punch_item', { home_id: action.homeId, text: action.text, assign_user_ids: action.assign, due_date: action.due || '', high_priority: action.high === true }, ctx);
    if(ok.error) return ok.error;
    const a = ok.action, job = a.homeId ? ctx.jobs.find(j=>j.id === a.homeId) : null;
    // a walk-through picture the hub uploaded just before calling: only our own storage, only where punch photos live
    const photoOk = (url, path)=>typeof url === 'string' && url.length < 1000 && /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/[^/]+\/o\/houses%2F/.test(url)
      && typeof path === 'string' && /^houses\/[^/]+\/photos\/punch-[\w.-]+\.jpg$/.test(path);
    const pics = (Array.isArray(action.photos) ? action.photos : []).slice(0, 6)
      .map((url, i)=>({ url, path: (Array.isArray(action.photoPaths) ? action.photoPaths : [])[i] })).filter(p=>photoOk(p.url, p.path));
    await db.collection('notes').add({
      todo: true, done: false, text: a.text, houseId: job ? job.id : '', houseLabel: job ? jobLabel(job) : 'General',
      due: a.due, priority: a.high ? 'high' : '', photos: pics.map(p=>p.url), photoPaths: pics.map(p=>p.path),
      mentions: a.assign, mentionNames: named(a.assign), by, at: now, readBy: {},
    });
    // told back to the hub, so the card can say whether its picture was kept
    action.photosSent = Array.isArray(action.photos) ? action.photos.length : 0;
    action.photosSaved = pics.length;
    return '';
  }
  if(action.type === 'add_service_request'){
    const job0 = action.homeId ? ctx.jobs.find(j=>j.id === action.homeId) : null;
    const ok = await assistantCheck('add_service_request', { home_id: action.homeId || '', description: action.description,
      name: job0 && action.name === job0.client ? '' : action.name, phone: job0 && action.phone === job0.phone ? '' : action.phone,
      email: job0 && action.email === job0.email ? '' : (action.email || ''), address: action.address }, ctx);
    if(ok.error) return ok.error;
    const a = ok.action, job = a.homeId ? ctx.jobs.find(j=>j.id === a.homeId) : null;
    // the photo of a paper form the hub uploaded just before calling: only our own storage, only where service photos live
    const pics = (Array.isArray(action.photos) ? action.photos : []).slice(0, 4)
      .filter(url=>typeof url === 'string' && url.length < 1000 && /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/[^/]+\/o\/service-photos%2F/.test(url));
    // each "• " line is one thing to fix → the request's items, ready to route in the Service Center
    const items = a.description.split('\n').map(l=>l.trim()).filter(l=>/^[•*-]\s*\S/.test(l))
      .map(l=>({ id: 'i' + Math.random().toString(36).slice(2, 9), text: l.replace(/^[•*-]\s*/, '').slice(0, 500), route: '' })).slice(0, 40);
    await db.collection('service-requests').add({
      name: a.name, phone: a.phone, email: a.email, address: a.address, lot: (job && job.lot) || '', description: a.description,
      photoUrls: pics, status: 'new', submittedAt: now, ...(job ? { houseId: job.id } : {}), ...(items.length > 1 ? { items } : {}),
      ...(action.fromPhoto ? { fromPaperForm: true } : {}), addedBy: by,
    });
    action.photosSent = Array.isArray(action.photos) ? action.photos.length : 0;
    action.photosSaved = pics.length;
    return '';
  }
  if(action.type === 'complete_punch_item'){
    const ok = await assistantCheck('complete_punch_item', { item_id: action.itemId }, ctx);
    if(ok.error) return ok.error;
    await db.collection('notes').doc(ok.action.itemId).update({ done: true, doneAt: now, doneBy: { uid: ctx.me.uid, name: ctx.me.name } });
    return '';
  }
  return 'That is not something the assistant can do.';
}

if(ASSISTANT_ON) exports.hubAssistant = onRequest({ cors: ALLOWED_ORIGINS, maxInstances: 5, timeoutSeconds: 300, memory: '1GiB', secrets: [ANTHROPIC_API_KEY] }, async (req, res)=>{
  if(req.method !== 'POST'){ res.status(405).json({ error: 'method' }); return; }
  try{
    const who = await staffFromRequest(req);
    if(!who){ res.status(401).json({ error: 'sign-in' }); return; }
    const body = req.body || {};
    const ctx = await assistantContext(who, body.context);
    ctx.access = await hubAccess(who);

    // The person pressed Confirm: do what was proposed.
    if(body.action === 'run'){
      const actions = Array.isArray(body.actions) ? body.actions.slice(0, 10) : [];
      const results = [];
      for(const a of actions){
        const problem = a && a.type === 'add_service_request' && !ctx.access.can('service') ? 'Service requests aren\'t part of your login.' : await assistantRun(a || {}, ctx);
        results.push({ ok: !problem, problem, ...(a && a.photosSent ? { photosSaved: a.photosSaved || 0 } : {}) });
      }
      logger.info('Assistant actions run', { by: ctx.me.name, actions: actions.map(a=>a && a.type), failed: results.filter(r=>!r.ok).length,
        photosSent: actions.map(a=>(a && a.photosSent) || 0), photosSaved: actions.map(a=>(a && a.photosSaved) || 0) });
      res.json({ results });
      return;
    }

    if(body.action !== 'ask'){ res.status(400).json({ error: 'action' }); return; }
    // a walk-through is a whole transcript, so it is allowed to be much longer than a spoken command
    const walk = body.walk === true;
    // a photo (a handwritten service request form, a picture of a problem…): one JPEG/PNG the hub already shrank
    const img = body.image && typeof body.image.data === 'string' && /^image\/(jpeg|png|webp)$/.test(body.image.type || '')
      && body.image.data.length < 6e6 && /^[A-Za-z0-9+/=]+$/.test(body.image.data.slice(0, 200)) ? body.image : null;
    const said = cleanText(body.text, walk ? 12000 : 1000) || (img ? 'Here is a photo.' : '');
    if(!said){ res.status(400).json({ error: 'text' }); return; }
    const text = walk ? 'This is the transcript of a walk-through I just recorded, in numbered clips. Please turn it into punch list items.\n\n' + said : said;
    // a little of the conversation so far, so "no, I meant lot 41" makes sense
    const history = (Array.isArray(body.history) ? body.history : []).slice(-6)
      .filter(h=>h && ['user', 'assistant'].includes(h.role) && typeof h.text === 'string' && h.text.trim())
      .map(h=>({ role: h.role, content: h.text.slice(0, 1500) }));
    while(history.length && history[0].role !== 'user') history.shift();
    const messages = [...history, { role: 'user', content: img
      ? [{ type: 'image', source: { type: 'base64', media_type: img.type, data: img.data } }, { type: 'text', text }]
      : text }];

    const sdk = require('@anthropic-ai/sdk');
    const Anthropic = sdk.Anthropic || sdk.default || sdk;
    const client = aiClient();
    const request = {
      model: ASSISTANT_MODEL,
      max_tokens: 16000,
      // short spoken commands: quick answers matter more than deep deliberation
      // (reading handwriting off a photo is worth more care)
      output_config: { effort: img ? 'medium' : 'low' },
      // the instructions never change, so they can be cached; the lists of homes and people follow
      system: [{ type: 'text', text: ASSISTANT_RULES, cache_control: { type: 'ephemeral' } }, { type: 'text', text: ctx.facts + (ctx.access.full ? '' : '\n\n' + NO_ACCESS_TEXT) }],
      tools: ASSISTANT_TOOLS.filter(t=>assistantMay(t.name, ctx.access)),
    };
    // If Claude's safety checks ever decline a request, let the service retry it on its fallback
    // model instead of failing. If this account can't use that option, carry on without it.
    let useFallbacks = true, container = '';
    const callClaude = async ()=>{
      if(useFallbacks){
        try{
          return await client.beta.messages.create({ ...request, messages, ...(container ? { container } : {}), betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
        } catch(err){
          if(!(err instanceof Anthropic.BadRequestError)) throw err;
          logger.warn('Assistant: fallback option not accepted, continuing without it', { message: err.message });
          useFallbacks = false;
        }
      }
      return client.messages.create({ ...request, messages, ...(container ? { container } : {}) });
    };

    const proposed = [];
    let reply = '', tokensIn = 0, tokensOut = 0;
    for(let turn = 0; turn < 14; turn++){
      const response = await callClaude();
      if(response.container && response.container.id) container = response.container.id;
      tokensIn += (response.usage.input_tokens || 0) + (response.usage.cache_read_input_tokens || 0) + (response.usage.cache_creation_input_tokens || 0);
      tokensOut += response.usage.output_tokens || 0;
      reply = response.content.filter(b=>b.type === 'text').map(b=>b.text).join('\n').trim() || reply;
      if(response.stop_reason === 'refusal'){ reply = 'Sorry, I can\'t help with that one.'; break; }
      if(response.stop_reason === 'pause_turn'){ messages.push({ role: 'assistant', content: response.content }); continue; }
      if(response.stop_reason !== 'tool_use') break;

      messages.push({ role: 'assistant', content: response.content });
      const results = [];
      for(const block of response.content.filter(b=>b.type === 'tool_use')){
        let content, isError = false;
        try{
          if(ASSISTANT_WRITES.includes(block.name)){
            const checked = await assistantCheck(block.name, block.input || {}, ctx);
            if(checked.error){ content = checked.error; isError = true; }
            else {
              proposed.push({ ...checked.action, summary: checked.summary });
              content = 'This is now on the person\'s screen with Confirm and Cancel. It has NOT been saved yet.';
            }
          } else {
            content = await assistantLookup(block.name, block.input || {}, ctx);
          }
        } catch(err){
          logger.error('Assistant tool failed', { tool: block.name, error: String(err) });
          content = 'That look-up failed.'; isError = true;
        }
        results.push({ type: 'tool_result', tool_use_id: block.id, content, ...(isError ? { is_error: true } : {}) });
      }
      messages.push({ role: 'user', content: results });
    }
    logger.info('Assistant request', { by: ctx.me.name, tokensIn, tokensOut, proposed: proposed.map(p=>p.type), ...(img ? { photo: true } : {}), ...(walk ? { walk: true, clips: proposed.map(p=>p.clip || 0) } : {}) });
    res.json({ reply: reply || (proposed.length ? 'Here is what I\'ll do once you confirm.' : 'Sorry, I didn\'t catch that. Could you say it another way?'), actions: proposed, links: ctx.links || [] });
  } catch(err){
    logger.error('hubAssistant failed', { error: String(err), status: err && err.status });
    // a status here means Claude's service answered with an error (bad key, out of credit, busy)
    if(err && err.status) res.status(502).json({ error: 'ai', status: err.status });
    else res.status(500).json({ error: 'server' });
  }
});

/* ============================================================
   demoSync — shared storage for the SELECTIONS DEMO only (demo/selections.html).
   Lets the office's screen and a "customer screen" on another device show the same made-up
   selection sheet: each screen checks in about once a second. Nothing here touches real homes.
   Sheets live in the `demo-selections` collection (written only by this function, so it needs no
   security rule). The sheet's id is the key — anyone with the link can open that sample sheet.
   REMOVE this function and delete that collection when the demo is retired or merged.
   ============================================================ */
const DEMO_FIELDS = ['name', 'name2', 'phone', 'email', 'dev', 'lot', 'model', 'stage', 'created', 'v1Date', 'updated', 'pricedOn', 'v1Snap', 'custom', 'favs', 'cos', 'signedOn', 'quoteOk', 'line', 'basePrice'];
// The demo's price list (read from BuilderTrend's master selections template) and its passcode are NOT in the public repo:
// functions/demo-catalog.json and functions/.env.alden-homes-hub (DEMO_CODE=…) are git-excluded and only travel with a deploy.
let DEMO_CATALOG = null, DEMO_COMPS = null;
try{ DEMO_CATALOG = require('./demo-catalog.json'); } catch(e){ /* not deployed with the list: the demo says so */ }
try{ DEMO_COMPS = require('./demo-comps.json'); } catch(e){ /* the historic-costs demo's 136 builds (git-excluded too) */ }
const DEMO_CODE = process.env.DEMO_CODE || '';
exports.demoSync = onRequest({ cors: ALLOWED_ORIGINS, maxInstances: 3 }, async (req, res)=>{
  if(req.method !== 'POST'){ res.status(405).json({ error: 'method' }); return; }
  const b = req.body || {};
  const id = typeof b.id === 'string' && /^L[a-z0-9]{4,12}$/.test(b.id) ? b.id : '';
  // The price list: handed over for the right passcode, or to a customer screen / shared link whose sheet exists.
  // Wrong passcodes are counted, and after 40 in an hour nobody gets in until the next hour (a 4-digit code needs that).
  if(b.action === 'catalog' || b.action === 'comps'){
    try{
      const wantComps = b.action === 'comps';
      if(!(wantComps ? DEMO_COMPS : DEMO_CATALOG) || !DEMO_CODE){ res.status(503).json({ error: 'not-set-up' }); return; }
      let ok = false;
      if(typeof b.code === 'string' && b.code){
        const gate = db.collection('demo-config').doc('gate'), hour = new Date().toISOString().slice(0, 13);
        const g = (await gate.get()).data() || {};
        const fails = g.hour === hour ? (g.fails || 0) : 0;
        if(fails >= 40){ res.status(429).json({ error: 'locked' }); return; }
        if(b.code === DEMO_CODE) ok = true; else await gate.set({ hour, fails: fails + 1 });
      } else if(id && !wantComps){
        ok = (await db.collection('demo-selections').doc(id).get()).exists;
      }
      if(!ok){ res.status(403).json({ error: 'code' }); return; }
      // each home style's pricing sheet setup travels with the list, so customer screens and links show the same sheet
      const setup = wantComps ? {} : (await db.collection('demo-config').doc('styles').get()).data() || {};
      res.json(wantComps ? { comps: DEMO_COMPS } : { catalog: DEMO_CATALOG, styles: setup.styles || {}, allow: setup.allow || {}, ceil: setup.ceil || {}, prices: setup.prices || {} });
    } catch(err){ logger.error('demoSync catalog failed', { error: String(err) }); res.status(500).json({ error: 'server' }); }
    return;
  }
  /* Home style setup (owner, 2026-10-14): per style, which pricing sheet lines are hidden (skip) and which are included in the
     base price at no charge (incl), e.g. a Percy's basement. demo-config/styles = { styles: { 'Percy': { skip:[selId], incl:[selId] } },
     allow: { selId#choice: amount } } — allow = the default amount of each allowance.
     Saved with the demo passcode; the whole set is replaced each time (the page always sends all of it). */
  if(b.action === 'stylesSet'){
    try{
      if(!DEMO_CODE || b.code !== DEMO_CODE){ res.status(403).json({ error: 'code' }); return; }
      const src = b.styles && typeof b.styles === 'object' ? b.styles : null;
      if(!src){ res.status(400).json({ error: 'styles' }); return; }
      const ids = a=>(Array.isArray(a) ? a : []).filter(x=>typeof x === 'string' && /^[A-Za-z0-9_]{1,30}$/.test(x)).slice(0, 600);
      const styles = {};
      Object.entries(src).slice(0, 80).forEach(([name, v])=>{
        if(typeof name !== 'string' || !name.trim() || name.length > 40 || !v || typeof v !== 'object') return;
        const skip = ids(v.skip), incl = ids(v.incl).filter(x=>!skip.includes(x));
        const ceil = v.ceil === 8 || v.ceil === 9 ? v.ceil : null;   // the style's standard ceiling height
        if(skip.length || incl.length || ceil) styles[name.trim()] = { skip, incl, ...(ceil ? { ceil } : {}) };
      });
      // allowance default amounts: { 'selId#choice': amount } — what the pricing sheet starts each allowance at
      const allow = {};
      Object.entries(b.allow && typeof b.allow === 'object' ? b.allow : {}).slice(0, 200).forEach(([k, v])=>{
        const n = Math.round(Number(v) * 100) / 100;
        if(/^[A-Za-z0-9_]{1,30}#\d{1,3}$/.test(k) && isFinite(n) && n >= 0 && n <= 1000000) allow[k] = n;
      });
      // ceiling height moves: { '8-9', '8-10', '9-10', '9-8': amount } (a credit is negative)
      const ceil = {};
      ['8-9', '8-10', '9-10', '9-8'].forEach(k=>{ const n = Math.round(Number((b.ceil || {})[k]) * 100) / 100; if(b.ceil && b.ceil[k] !== undefined && b.ceil[k] !== '' && isFinite(n) && Math.abs(n) <= 1000000) ceil[k] = n; });
      // other back-end prices: { 'door-framed': 950, 'fin-bn': 120 } (null/'' = not set yet = "price to come")
      const prices = {};
      Object.entries(b.prices && typeof b.prices === 'object' ? b.prices : {}).slice(0, 100).forEach(([k, v])=>{
        const n = Math.round(Number(v) * 100) / 100;
        if(/^[a-z0-9_-]{1,30}$/.test(k) && v !== null && v !== '' && isFinite(n) && Math.abs(n) <= 1000000) prices[k] = n;
      });
      await db.collection('demo-config').doc('styles').set({ styles, allow, ceil, prices, updatedAt: new Date().toISOString() });
      res.json({ ok: true, styles, allow, ceil, prices });
    } catch(err){ logger.error('demoSync stylesSet failed', { error: String(err) }); res.status(500).json({ error: 'server' }); }
    return;
  }
  if(!id){ res.status(400).json({ error: 'id' }); return; }
  const ref = db.collection('demo-selections').doc(id);
  try{
    if(b.action === 'get'){
      const doc = await ref.get();
      if(!doc.exists){ res.json({ missing: true }); return; }
      const d = doc.data();
      res.json(d.rev > (Number(b.since) || 0) ? { rev: d.rev, sheet: JSON.parse(d.sheet), nav: d.nav || null } : { rev: d.rev, nav: d.nav || null });
      return;
    }
    if(b.action === 'patch'){
      // Only what changed is sent (answers set or removed, whole fields replaced), and it is applied to
      // the stored copy inside a transaction — so two screens tapping at once don't wipe each other out.
      const out = await db.runTransaction(async tx=>{
        const doc = await tx.get(ref);
        let sheet, rev = 0, nav = null;
        if(doc.exists){ sheet = JSON.parse(doc.data().sheet); rev = doc.data().rev || 0; nav = doc.data().nav || null; }
        else if(b.full && typeof b.full === 'object' && !Array.isArray(b.full)) sheet = b.full;
        else return { missing: true };
        if(!sheet.answers || typeof sheet.answers !== 'object') sheet.answers = {};
        const ans = b.ans && typeof b.ans === 'object' ? b.ans : {};
        Object.keys(ans).slice(0, 300).forEach(k=>{ sheet.answers[k] = ans[k]; });
        (Array.isArray(b.del) ? b.del : []).slice(0, 300).forEach(k=>{ delete sheet.answers[k]; });
        const top = b.top && typeof b.top === 'object' ? b.top : {};
        DEMO_FIELDS.forEach(f=>{ if(f in top) sheet[f] = top[f]; });
        sheet.id = id;
        if(b.nav && typeof b.nav === 'object') nav = { tab: String(b.nav.tab || '').slice(0, 20), roomId: String(b.nav.roomId || '').slice(0, 20) };
        const text = JSON.stringify(sheet);
        if(text.length > 60000) return { tooBig: true };
        rev++;
        tx.set(ref, { sheet: text, rev, nav, at: new Date().toISOString() });
        return { rev, sheet, nav };
      });
      if(out.tooBig){ res.status(413).json({ error: 'size' }); return; }
      res.json(out);
      return;
    }
    res.status(400).json({ error: 'action' });
  } catch(err){
    logger.error('demoSync failed', { error: String(err) });
    res.status(500).json({ error: 'server' });
  }
});

/* ============================================================
   selectionsApi — the REAL selections & pricing sheets (selections.html), moved over from the demo (owner, 2026-10-19).
   Sheets live in `selection-sheets/{id}` = { sheet (JSON text), rev, nav, key, join, presentUntil, houseId, at, by } and the
   style setup / allowance / option prices in `settings/selections` — both written and read ONLY here, so no security rule is
   needed (clients can't touch them directly).
   - Staff (Firebase ID token): boot (price list + setup + every sheet + the team), get / patch (only what changed, in a
     transaction, like the demo), stylesSet, present (opens a customer screen for 12 hours: returns a 6-digit join code),
     remove, sign (makes the home: links the lot's home in `jobs` or adds one, and sets its sale price in `job-sales`).
   - Anyone holding a sheet's link (id + key): get (no office notes, follow-ups or our costs), catalog; patch (picks only)
     only while a customer screen is open; join (6-digit code -> the link).
   A custom item that "needs a price" from a teammate puts a bell notice (notes, kind 'selPrice') on that person.
   The price list itself is functions/demo-catalog.json (git-excluded; travels with a deploy).
   ============================================================ */
const SEL_FIELDS = [...DEMO_FIELDS, 'notes', 'follow', 'address', 'versions', 'housePrice', 'lotPrice', 'linePhotos', 'family', 'signedScan', 'signedPaper'];   // linePhotos = office photos on the summary's lines; family = first sheet's id when a customer has several homes
// office only: notes, follow-ups, earlier versions, and how the base price splits into house + lot (the buyer only sees the base price)
const SEL_OFFICE_ONLY = ['notes', 'follow', 'versions', 'housePrice', 'lotPrice'];   // versions = earlier copies of the pricing sheet, for the office only
const selRef = id=>db.collection('selection-sheets').doc(id);
const selKey = ()=>require('crypto').randomBytes(12).toString('hex');
// what a link-holder sees: no office notes / follow-up, no "our cost" on custom items or change orders
function selPublic(sheet){
  const s = JSON.parse(JSON.stringify(sheet || {}));
  SEL_OFFICE_ONLY.forEach(f=>{ delete s[f]; });
  ['custom', 'cos'].forEach(f=>{ if(Array.isArray(s[f])) s[f].forEach(c=>{ if(c && typeof c === 'object') delete c.cost; }); });
  return s;
}
async function selSetup(){
  const ref = db.collection('settings').doc('selections');
  const d = await ref.get();
  if(d.exists) return d.data();
  // first time: start from the demo's setup (styles, allowance amounts, ceiling and option prices the owner already set)
  const demo = (await db.collection('demo-config').doc('styles').get()).data() || {};
  const setup = { styles: demo.styles || {}, allow: demo.allow || {}, ceil: demo.ceil || {}, prices: demo.prices || {}, updatedAt: new Date().toISOString(), from: 'demo' };
  await ref.set(setup);
  return setup;
}
// a "needs a price" custom item asked of a teammate -> one bell notice for them (once per item)
async function selPriceAsks(id, before, after, who){
  const was = new Set((Array.isArray(before && before.custom) ? before.custom : []).filter(c=>c && c.pending && c.askUid).map(c=>c.askUid + '|' + c.desc));
  const fresh = (Array.isArray(after && after.custom) ? after.custom : []).filter(c=>c && c.pending && typeof c.askUid === 'string' && c.askUid && !was.has(c.askUid + '|' + c.desc));
  const label = [after.name, [after.dev, after.lot ? 'Lot ' + after.lot : ''].filter(Boolean).join(' ')].filter(Boolean).join(' · ');
  for(const c of fresh.slice(0, 10)){
    await db.collection('notes').add({ houseId: after.houseId || '', houseLabel: String(label || 'a selection sheet').slice(0, 120), sheetId: id,
      text: 'Needs a price on the selection sheet: ' + String(c.desc || '').slice(0, 300), by: { uid: who.uid, name: staffName(who) },
      mentions: [c.askUid], kind: 'selPrice', at: new Date().toISOString(), readBy: {} });
  }
}
exports.selectionsApi = onRequest({ cors: ALLOWED_ORIGINS, maxInstances: 10, timeoutSeconds: 300, memory: '1GiB', ...(ASSISTANT_ON ? { secrets: [ANTHROPIC_API_KEY] } : {}) }, async (req, res)=>{
  if(req.method !== 'POST'){ res.status(405).json({ error: 'method' }); return; }
  const b = req.body || {};
  const id = typeof b.id === 'string' && /^L[a-z0-9]{4,16}$/.test(b.id) ? b.id : '';
  try{
    let who = await staffFromRequest(req);
    if(who && !(await hubAccess(who)).can('selections')) who = null;   // Selections isn't ticked for this login: same as anyone with a link
    const now = new Date();

    /* ---------- anyone with a link ---------- */
    if(!who){
      if(b.action === 'join'){
        const code = String(b.code || '').replace(/\D/g, '');
        const gate = db.collection('settings').doc('selections-gate'), hour = now.toISOString().slice(0, 13);
        const g = (await gate.get()).data() || {};
        const fails = g.hour === hour ? (g.fails || 0) : 0;
        if(fails >= 40){ res.status(429).json({ error: 'locked' }); return; }
        const hit = code.length === 6 ? (await db.collection('selection-sheets').where('join', '==', code).limit(1).get()).docs[0] : null;
        if(!hit || !(hit.data().presentUntil > now.toISOString())){ await gate.set({ hour, fails: fails + 1 }); res.status(404).json({ error: 'code' }); return; }
        res.json({ id: hit.id, k: hit.data().key });
        return;
      }
      /* SHOWROOM TV (owner, 2026-12-18): one TV page set up once with a long key (settings/selections-tv.key, made in the hub's
         Selections settings). It shows nothing until a rep presses "Show on TV" (staff action tvShow writes { sheetId, q, n, at }),
         then that sheet's picture question; idle again after 4 hours or "Clear the TV". Public copy of the sheet only (selPublic). */
      if(b.action === 'tvGet'){
        const tv = (await db.collection('settings').doc('selections-tv').get()).data() || {};
        if(!tv.key || typeof b.tv !== 'string' || b.tv !== tv.key){ res.status(404).json({ error: 'tv' }); return; }
        const live = tv.sheetId && tv.at && (now - new Date(tv.at)) < 4 * 3600 * 1000;
        if(!live){ res.json({ idle: true, n: tv.n || 0 }); return; }
        const doc = await selRef(tv.sheetId).get();
        if(!doc.exists){ res.json({ idle: true, n: tv.n || 0 }); return; }
        const d = doc.data();
        if(Number(b.n) === (tv.n || 0) && Number(b.rev) === (d.rev || 0)){ res.json({ same: true }); return; }
        res.json({ n: tv.n || 0, rev: d.rev || 0, id: tv.sheetId, k: d.key, q: tv.q || '', sheet: selPublic(JSON.parse(d.sheet)) });
        return;
      }
      if(!id || typeof b.k !== 'string' || !b.k){ res.status(401).json({ error: 'sign-in' }); return; }
      const doc = await selRef(id).get();
      if(!doc.exists || doc.data().key !== b.k){ res.status(404).json({ error: 'missing' }); return; }
      const d = doc.data();
      if(b.action === 'catalog'){
        if(!DEMO_CATALOG){ res.status(503).json({ error: 'not-set-up' }); return; }
        const setup = await selSetup();
        res.json({ catalog: DEMO_CATALOG, styles: setup.styles || {}, allow: setup.allow || {}, ceil: setup.ceil || {}, prices: setup.prices || {}, over: setup.over || {}, bases: setup.bases || {}, doors: setup.doors || [] });
        return;
      }
      if(b.action === 'get'){
        // the buyer opened the pricing sheet link (?quote=): tell whoever last worked on the sheet, once per confirmed version
        if(b.seen === 'quote'){
          try{
            const sh = JSON.parse(d.sheet), ok = sh.quoteOk || '';
            if(ok && (!d.quoteSeen || d.quoteSeen.ok !== ok)){
              await selRef(id).update({ quoteSeen: { at: now.toISOString(), ok } });
              let uid = '';
              if(d.by){ try{ uid = (/@/.test(d.by) ? await admin.auth().getUserByEmail(d.by) : await admin.auth().getUser(d.by)).uid; }catch(_){ } }
              await notifyBuyerSeen(uid, `${sh.name || 'The buyer'} opened their pricing sheet.`, `selections.html?open=${encodeURIComponent(id)}`, String(sh.name || ''));
            }
          } catch(err){ logger.error('quote seen failed', err); }
        }
        res.json(d.rev > (Number(b.since) || 0) ? { rev: d.rev, sheet: selPublic(JSON.parse(d.sheet)), nav: d.nav || null, presenting: d.presentUntil > now.toISOString() }
          : { rev: d.rev, nav: d.nav || null, presenting: d.presentUntil > now.toISOString() });
        return;
      }
      if(b.action === 'patch'){
        // the customer's screen: picks only, and only while the office has it open
        const out = await db.runTransaction(async tx=>{
          const x = await tx.get(selRef(id)); const xd = x.data();
          if(!(xd.presentUntil > new Date().toISOString())) return { closed: true };
          const sheet = JSON.parse(xd.sheet);
          if(sheet.stage === 'signed') return { rev: xd.rev, sheet: selPublic(sheet), nav: xd.nav || null };
          // where the customer's screen is (owner, 2026-12-03: both screens follow whoever moved last)
          const navIn = b.nav && typeof b.nav === 'object' ? { tab: String(b.nav.tab || '').slice(0, 20), roomId: String(b.nav.roomId || '').slice(0, 30) } : null;
          const ans = b.ans && typeof b.ans === 'object' ? b.ans : {};
          if(navIn && !Object.keys(ans).length && !(Array.isArray(b.del) && b.del.length) && !(b.top && b.top.favs)){
            tx.update(selRef(id), { nav: navIn }); return { rev: xd.rev || 0, nav: navIn }; }
          sheet.answers = sheet.answers && typeof sheet.answers === 'object' ? sheet.answers : {};
          Object.keys(ans).slice(0, 300).forEach(k=>{ if(/^[A-Za-z0-9_:@~.-]{1,60}(#\d{1,3})?$/.test(k)) sheet.answers[k] = ans[k]; });
          (Array.isArray(b.del) ? b.del : []).slice(0, 300).forEach(k=>{ delete sheet.answers[k]; });
          if(b.top && b.top.favs && typeof b.top.favs === 'object') sheet.favs = b.top.favs;
          const text = JSON.stringify(sheet);
          if(text.length > 200000) return { tooBig: true };
          tx.update(selRef(id), { sheet: text, rev: (xd.rev || 0) + 1, at: new Date().toISOString(), ...(navIn ? { nav: navIn } : {}) });
          return { rev: (xd.rev || 0) + 1, sheet: selPublic(sheet), nav: navIn || xd.nav || null };
        });
        if(out.closed){ res.status(403).json({ error: 'closed' }); return; }
        if(out.tooBig){ res.status(413).json({ error: 'size' }); return; }
        res.json(out);
        return;
      }
      res.status(400).json({ error: 'action' });
      return;
    }

    /* ---------- staff ---------- */
    if(b.action === 'boot'){
      if(!DEMO_CATALOG){ res.status(503).json({ error: 'not-set-up' }); return; }
      const [setup, snap, users] = await Promise.all([selSetup(), db.collection('selection-sheets').get(), admin.auth().listUsers(1000)]);
      const team = users.users.filter(u=>u.email && !u.disabled).map(u=>({ uid: u.uid, name: staffName(u) })).sort((x, y)=>x.name.localeCompare(y.name));
      const sheets = snap.docs.map(d=>({ id: d.id, key: d.data().key, rev: d.data().rev || 0, houseId: d.data().houseId || '', quoteSeen: d.data().quoteSeen || null, sheet: JSON.parse(d.data().sheet) }));
      res.json({ catalog: DEMO_CATALOG, styles: setup.styles || {}, allow: setup.allow || {}, ceil: setup.ceil || {}, prices: setup.prices || {}, over: setup.over || {}, bases: setup.bases || {}, sizes: setup.sizes || {}, doors: setup.doors || [], changed: setup.changed || {}, sheets, team });
      return;
    }
    /* SCAN A QUESTIONNAIRE (owner, 2026-12-18: "when they upload say a pricing paper sheet it should take it fill out the pricing
       questions in the lead then notify them what questions are unanswered"): photos of the filled-in paper + the page's key of this
       home's questions and choices (as printed) → Claude reads the circles, underlines and handwriting and returns proposed picks. Nothing
       is saved here: the page shows them for review and only applies what the person accepts. */
    if(b.action === 'scanRead'){
      if(!ASSISTANT_ON){ res.status(503).json({ error: 'off' }); return; }
      const imgs = (Array.isArray(b.images) ? b.images : []).filter(x=>x && typeof x.data === 'string' && /^image\/(jpeg|png|webp)$/.test(x.type)).slice(0, 16);
      const key = Array.isArray(b.key) ? b.key.slice(0, 600) : [];
      if(!imgs.length || !key.length){ res.status(400).json({ error: 'nothing' }); return; }
      const kind = b.kind === 'S' ? 'SELECTIONS' : 'PRICING';
      const schema = { type: 'object', additionalProperties: false, required: ['picks', 'notes', 'unclear'], properties: {
        picks: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['q', 'i', 'qty', 'amount', 'text', 'sure', 'why'], properties: {
          q: { type: 'string' }, i: { type: 'integer' }, qty: { type: ['number', 'null'] }, amount: { type: ['number', 'null'] }, text: { type: ['string', 'null'] }, sure: { type: 'boolean' }, why: { type: 'string' } } } },
        notes: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['sec', 'q', 'text'], properties: { sec: { type: 'string' }, q: { type: 'string' }, text: { type: 'string' } } } },
        unclear: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['q', 'why'], properties: { q: { type: 'string' }, why: { type: 'string' } } } } } };
      const system = `You read photos of a filled-in paper ${kind} questionnaire from Alden Homes (a home builder). A helper marked it by hand during a meeting with a home buyer.
How the paper works: each section lists questions with their choices separated by "or". The UNDERLINED choice is the standard and is printed that way: an underline is NOT a pick. A pick is a choice the helper CIRCLED, ticked, highlighted or otherwise marked by hand. Printed ovals around a choice mean it was already chosen before printing: keep those as picks too. "Add-ons (circle any)" rows list yes/no extras: each circled one is a pick. "Amounts" rows have blanks for dollar amounts, square feet, feet or text: a filled blank is a pick of that choice with its number. Lines marked "on screen / TV" have a blank where the helper writes the colour or style chosen: match the writing to that question's choices. Crossed-out marks are not picks.
You get the KEY: every question on this home's sheet, as JSON { q: question id, t: question, sec: section, c: [{ i: choice index, t: choice text, amt: '$' | 'sq ft' | 'ft' | 'text' when it is a blank }] }.
Return:
- picks: one per marked choice: q and i from the KEY (never invent ids). qty = a count or the number of sq ft / ft written (null if none), amount = a dollar amount written for '$' blanks (null otherwise), text = handwriting for 'text' blanks (null otherwise). sure = false when the mark or the handwriting is hard to read or could belong to a neighbouring line; why = a few words saying what you saw ("circled", "written: Cypress", "unclear mark between two choices").
- notes: EVERY handwritten note or comment anywhere on the pages (Notes lines, margins, beside or between questions, arrows, the header, the back). Copy the words as written (fix nothing but obvious spelling); put "(?)" after a word you can't read. sec = the section it sits in or points to ('' if none), q = the question id from the KEY when the note is clearly about one question ('' otherwise). Handwriting that only fills a blank (an amount, sq ft, a colour on its line) is a pick, not a note.
- unclear: questions where something is marked but you cannot tell what (q from the KEY, why in a few words).
Do not report questions that were left alone: those stay standard.`;
      const content = [...imgs.map(x=>({ type: 'image', source: { type: 'base64', media_type: x.type, data: x.data } })), { type: 'text', text: 'KEY:\n' + JSON.stringify(key) }];
      try{
        const msg = await aiClient().messages.stream({ model: INV_MODEL, max_tokens: 16000, output_config: { effort: 'medium', format: { type: 'json_schema', schema } },
          system, messages: [{ role: 'user', content }] }).finalMessage();
        if(msg.stop_reason === 'refusal' || msg.stop_reason === 'max_tokens'){ res.status(502).json({ error: msg.stop_reason }); return; }
        const out = JSON.parse(msg.content.filter(x=>x.type === 'text').map(x=>x.text).join(''));
        logger.info('scanRead', { id, kind, pages: imgs.length, picks: out.picks.length, unclear: out.unclear.length, by: who.email || '' });
        res.json(out);
      } catch(err){ logger.error('scanRead failed', err); res.status(502).json({ error: 'read' }); }
      return;
    }
    if(b.action === 'tvSetup'){
      const ref = db.collection('settings').doc('selections-tv'), tv = (await ref.get()).data() || {};
      let key = tv.key;
      if(!key || b.reset){ key = newToken(); await ref.set({ key, keyAt: now.toISOString(), keyBy: who.email || '' }, { merge: true }); }
      res.json({ key, showing: tv.sheetId && tv.at && (now - new Date(tv.at)) < 4 * 3600 * 1000 ? { id: tv.sheetId, q: tv.q || '' } : null });
      return;
    }
    if(b.action === 'tvShow'){
      // id '' = clear the TV
      const ref = db.collection('settings').doc('selections-tv'), tv = (await ref.get()).data() || {};
      const sid = typeof b.id === 'string' && /^L[a-z0-9]{4,16}$/.test(b.id) ? b.id : '';
      await ref.set({ sheetId: sid, q: String(b.q || '').slice(0, 40), at: now.toISOString(), by: who.email || '', n: (tv.n || 0) + 1 }, { merge: true });
      res.json({ ok: true, setup: !!tv.key });
      return;
    }
    if(b.action === 'stylesSet'){
      const src = b.styles && typeof b.styles === 'object' ? b.styles : null;
      if(!src){ res.status(400).json({ error: 'styles' }); return; }
      const ids = a=>(Array.isArray(a) ? a : []).filter(x=>typeof x === 'string' && /^[A-Za-z0-9_]{1,30}$/.test(x)).slice(0, 600);
      const styles = {};
      Object.entries(src).slice(0, 80).forEach(([name, v])=>{
        if(typeof name !== 'string' || !name.trim() || name.length > 40 || !v || typeof v !== 'object') return;
        const skip = ids(v.skip), incl = ids(v.incl).filter(x=>!skip.includes(x));
        const ceil = v.ceil === 8 || v.ceil === 9 ? v.ceil : null;
        if(skip.length || incl.length || ceil) styles[name.trim()] = { skip, incl, ...(ceil ? { ceil } : {}) };
      });
      const allow = {};
      Object.entries(b.allow && typeof b.allow === 'object' ? b.allow : {}).slice(0, 200).forEach(([k, v])=>{
        const n = Math.round(Number(v) * 100) / 100;
        if(/^[A-Za-z0-9_]{1,30}#\d{1,3}$/.test(k) && isFinite(n) && n >= 0 && n <= 1000000) allow[k] = n;
      });
      // 'ft' = each extra foot of ceiling height (owner, 2026-11-09); the old move prices are kept so older sheets still read
      const ceil = {};
      ['ft', '8-9', '8-10', '9-10', '9-8'].forEach(k=>{ const n = Math.round(Number((b.ceil || {})[k]) * 100) / 100; if(b.ceil && b.ceil[k] !== undefined && b.ceil[k] !== '' && isFinite(n) && Math.abs(n) <= 1000000) ceil[k] = n; });
      const prices = {};
      Object.entries(b.prices && typeof b.prices === 'object' ? b.prices : {}).slice(0, 200).forEach(([k, v])=>{
        const n = Math.round(Number(v) * 100) / 100;
        if(/^[a-z0-9_-]{1,30}$/.test(k) && v !== null && v !== '' && isFinite(n) && Math.abs(n) <= 1000000) prices[k] = n;
      });
      // any choice's price, changed from BuilderTrend's: { 'questionId|choice name': price } (owner, 2026-10-21; a credit is negative)
      const over = {};
      Object.entries(b.over && typeof b.over === 'object' ? b.over : {}).slice(0, 3000).forEach(([k, v])=>{
        const n = Math.round(Number(v) * 100) / 100;
        if(typeof k === 'string' && k.length <= 200 && k.includes('|') && v !== null && v !== '' && isFinite(n) && Math.abs(n) <= 5000000) over[k] = n;
      });
      // base price per home style (owner, 2026-10-21): { 'Percy': 297900 } — a new lead starts with it
      const bases = {};
      Object.entries(b.bases && typeof b.bases === 'object' ? b.bases : {}).slice(0, 120).forEach(([k, v])=>{
        const n = Math.round(Number(v));
        if(typeof k === 'string' && k.trim() && k.length <= 40 && v !== null && v !== '' && isFinite(n) && n > 0 && n <= 20000000) bases[k.trim()] = n;
      });
      const before = (await db.collection('settings').doc('selections').get()).data() || {};
      // size per home style (owner, 2026-10-26, for permit forms): { 'Percy': { sqft, len, wid, hgt } } — kept as is when not sent
      let sizes = before.sizes && typeof before.sizes === 'object' ? before.sizes : {};
      if(b.sizes && typeof b.sizes === 'object'){
        sizes = {};
        Object.entries(b.sizes).slice(0, 120).forEach(([k, v])=>{
          if(typeof k !== 'string' || !k.trim() || k.length > 40 || !v || typeof v !== 'object') return;
          const o = {}; ['sqft', 'len', 'wid', 'hgt'].forEach(f=>{ const n = Math.round(Number(v[f]) * 10) / 10; if(v[f] !== '' && v[f] != null && isFinite(n) && n > 0 && n < 100000) o[f] = n; });
          if(Object.keys(o).length) sizes[k.trim()] = o;
        });
      }
      // the office's own front door colours (owner, 2026-10-27): [{ name, num, hex }] — Benjamin Moore name, number and a shade for the screen
      let doors = Array.isArray(before.doors) ? before.doors : [];
      if(Array.isArray(b.doors)){
        doors = b.doors.slice(0, 300).map(x=>x && typeof x === 'object' ? { name: String(x.name || '').trim().slice(0, 60), num: String(x.num || '').trim().slice(0, 20), hex: String(x.hex || '').trim().toLowerCase() } : null)
          .filter(x=>x && x.name && /^#[0-9a-f]{6}$/.test(x.hex));
      }
      /* who changed each price last (owner, 2026-10-26): compared with what was saved before, every price that's different (set, changed
         or cleared) gets { by, at } under 'group:key' — groups prices / over / allow / ceil / bases. Older entries are kept. */
      const changed = { ...(before.changed && typeof before.changed === 'object' ? before.changed : {}) };
      const by = String(who.name || String(who.email || '').split('@')[0] || 'Someone').slice(0, 60), at = now.toISOString();
      Object.entries({ prices, over, allow, ceil, bases }).forEach(([g, next])=>{
        const prev = before[g] && typeof before[g] === 'object' ? before[g] : {};
        new Set([...Object.keys(prev), ...Object.keys(next)]).forEach(k=>{ if(prev[k] !== next[k]) changed[g + ':' + k] = { by, at }; });
      });
      Object.keys(changed).slice(0, Math.max(0, Object.keys(changed).length - 4000)).forEach(k=>{ delete changed[k]; });
      await db.collection('settings').doc('selections').set({ styles, allow, ceil, prices, over, bases, sizes, doors, changed, updatedAt: now.toISOString(), updatedBy: who.email || who.uid });
      res.json({ ok: true, styles, allow, ceil, prices, over, bases, sizes, doors, changed });
      return;
    }
    if(!id){ res.status(400).json({ error: 'id' }); return; }
    if(b.action === 'get'){
      const doc = await selRef(id).get();
      if(!doc.exists){ res.json({ missing: true }); return; }
      const d = doc.data();
      res.json(d.rev > (Number(b.since) || 0) ? { rev: d.rev, sheet: JSON.parse(d.sheet), nav: d.nav || null, key: d.key, houseId: d.houseId || '', quoteSeen: d.quoteSeen || null } : { rev: d.rev, nav: d.nav || null, quoteSeen: d.quoteSeen || null });
      return;
    }
    if(b.action === 'patch'){
      let before = null;
      const out = await db.runTransaction(async tx=>{
        const doc = await tx.get(selRef(id));
        let sheet, rev = 0, nav = null, key = '', houseId = '';
        if(doc.exists){ const d = doc.data(); sheet = JSON.parse(d.sheet); rev = d.rev || 0; nav = d.nav || null; key = d.key; houseId = d.houseId || ''; }
        else if(b.full && typeof b.full === 'object' && !Array.isArray(b.full)){ sheet = b.full; key = selKey(); }
        else return { missing: true };
        before = JSON.parse(JSON.stringify(sheet));
        if(!sheet.answers || typeof sheet.answers !== 'object') sheet.answers = {};
        const ans = b.ans && typeof b.ans === 'object' ? b.ans : {};
        Object.keys(ans).slice(0, 600).forEach(k=>{ sheet.answers[k] = ans[k]; });
        (Array.isArray(b.del) ? b.del : []).slice(0, 600).forEach(k=>{ delete sheet.answers[k]; });
        const top = b.top && typeof b.top === 'object' ? b.top : {};
        SEL_FIELDS.forEach(f=>{ if(f in top) sheet[f] = top[f]; });
        sheet.id = id; sheet.houseId = houseId;
        if(b.nav && typeof b.nav === 'object') nav = { tab: String(b.nav.tab || '').slice(0, 20), roomId: String(b.nav.roomId || '').slice(0, 30) };
        const text = JSON.stringify(sheet);
        if(text.length > 200000) return { tooBig: true };
        rev++;
        const data = { sheet: text, rev, nav, key, at: now.toISOString(), by: who.email || who.uid, name: String(sheet.name || '').slice(0, 120), stage: String(sheet.stage || '') };
        if(doc.exists) tx.update(selRef(id), data); else tx.set(selRef(id), { ...data, houseId: '', created: now.toISOString() });
        return { rev, sheet, nav, key, houseId };
      });
      if(out.tooBig){ res.status(413).json({ error: 'size' }); return; }
      if(!out.missing) await selPriceAsks(id, before, out.sheet, who).catch(err=>logger.error('selPrice notice failed', { error: String(err) }));
      res.json(out);
      return;
    }
    if(b.action === 'present'){
      // a customer screen for 12 hours; the 6-digit code lets another device join it
      const code = String(require('crypto').randomInt(0, 1000000)).padStart(6, '0');
      const until = new Date(now.getTime() + 12 * 3600 * 1000).toISOString();
      const doc = await selRef(id).get();
      if(!doc.exists){ res.status(404).json({ error: 'missing' }); return; }
      await selRef(id).update({ join: code, presentUntil: until });
      res.json({ code, k: doc.data().key, until });
      return;
    }
    if(b.action === 'remove'){
      const doc = await selRef(id).get();
      if(doc.exists && JSON.parse(doc.data().sheet).stage === 'signed'){ res.status(409).json({ error: 'signed' }); return; }
      await selRef(id).delete();
      res.json({ ok: true });
      return;
    }
    if(b.action === 'sign'){
      // the sheet is signed: its home is the lot's home in the hub (same development + lot) or a new one, and its sale price is set
      const doc = await selRef(id).get();
      if(!doc.exists){ res.status(404).json({ error: 'missing' }); return; }
      const d = doc.data(), sheet = JSON.parse(d.sheet);
      if(sheet.stage !== 'signed'){ res.status(409).json({ error: 'not-signed' }); return; }
      const sale = b.sale && typeof b.sale === 'object' ? b.sale : {};
      const price = Math.round(Number(sale.price) * 100) / 100;
      if(!isFinite(price) || price <= 0){ res.status(400).json({ error: 'price' }); return; }
      const cut = (s, n)=>String(s == null ? '' : s).slice(0, n);
      const lines = (Array.isArray(sale.lines) ? sale.lines : []).slice(0, 800).map(l=>({ bt: cut(l.bt, 12), title: cut(l.title, 160), choice: cut(l.choice, 240), price: Math.round(Number(l.price) * 100) / 100 || 0 }));
      const lotKey = l=>String(l == null ? '' : l).toLowerCase().replace(/lot|#|\s/g, '').replace(/^0+(?=\d)/, '');
      let houseId = d.houseId || '', created = false;
      if(!houseId && sheet.dev && sheet.lot){
        const jobs = await db.collection('jobs').get();
        const hit = jobs.docs.find(j=>String(j.data().community || '').toUpperCase() === String(sheet.dev).toUpperCase() && lotKey(j.data().lot) === lotKey(sheet.lot));
        if(hit) houseId = hit.id;
      }
      const client = [sheet.name, sheet.name2].filter(Boolean).join(' & ');
      if(!houseId){
        const ref = db.collection('jobs').doc();
        await ref.set({ community: cut(String(sheet.dev || '').toUpperCase(), 10), lot: cut(sheet.lot, 20), model: cut(sheet.model, 60), client: cut(client, 120), address: cut(sheet.address, 160),
          phone: cut(sheet.phone, 40), email: cut(sheet.email, 120), filesUrl: '', plan: '', draftsman: '', fndn: '', walk: '', move: '', settle: '',
          addedFrom: 'selections', selectionSheet: id, addedAt: now.toISOString() });
        houseId = ref.id; created = true;
      } else {
        // fill in what the home doesn't have yet (never overwrite what the office typed)
        const ref = db.collection('jobs').doc(houseId), j = (await ref.get()).data() || {};
        const fill = {};
        if(!j.client && client) fill.client = cut(client, 120);
        if(!j.model && sheet.model) fill.model = cut(sheet.model, 60);
        if(!j.phone && sheet.phone) fill.phone = cut(sheet.phone, 40);
        if(!j.email && sheet.email) fill.email = cut(sheet.email, 120);
        if(!j.address && sheet.address) fill.address = cut(sheet.address, 160);
        fill.selectionSheet = id;
        await ref.update(fill);
      }
      if(typeof b.basement === 'boolean') await db.collection('jobs').doc(houseId).update({ basement: b.basement });
      // the home's size from its sheet (style size + what the buyer added), for permit forms
      if(b.size && typeof b.size === 'object' && Number(b.size.sqft) > 0){
        const sz = {}; ['sqft', 'added', 'other', 'len', 'wid', 'hgt'].forEach(f=>{ const n = Math.round(Number(b.size[f]) * 10) / 10; if(isFinite(n) && n) sz[f] = n; });
        await db.collection('jobs').doc(houseId).update({ sqft: sz.sqft, size: sz });
      }
      await db.collection('job-sales').doc(houseId).set({ price, lines, source: 'hub', sheetId: id, note: 'From the signed selection sheet', setAt: now.toISOString(), setBy: staffName(who) });
      // signed = ready to go: whoever switched on "A home is signed and needs permits" hears about it (bell + email), once per home
      try{
        const jref = db.collection('jobs').doc(houseId), jj = (await jref.get()).data() || {};
        if(!jj.permitsNotified){
          const wanted = await staffWanting('permitsNeeded');
          if(wanted.length) await db.collection('notes').add({ houseId, houseLabel: cut([jj.community, jj.lot ? 'Lot ' + jj.lot : '', jj.client].filter(Boolean).join(' · '), 120),
            text: `${jj.client || 'This home'} signed their selection sheet. The permit applications need to be filled out, checked and sent.`,
            by: { uid: '', name: 'Selections' }, mentions: wanted, kind: 'permitsNeeded', at: now.toISOString(), readBy: {} });
          await jref.update({ permitsNotified: now.toISOString() });
        }
      } catch(err){ logger.error('permits notice failed', { houseId, error: String(err) }); }
      sheet.houseId = houseId;
      await selRef(id).update({ houseId, sheet: JSON.stringify(sheet), rev: (d.rev || 0) + 1 });
      logger.info('Selection sheet signed', { id, houseId, created, price, by: who.email });
      res.json({ houseId, created });
      return;
    }
    res.status(400).json({ error: 'action' });
  } catch(err){
    logger.error('selectionsApi failed', { action: b.action, error: String(err) });
    res.status(500).json({ error: 'server' });
  }
});

/* ============================================================
   INVOICES (owner, 2026-10-26). The accountant scans the week's invoices (mail and PDFs) into one PDF and uploads it on
   invoices.html. Claude reads every page: where each invoice starts and ends, vendor, invoice #, date, total, PO / job and ship-to,
   then which home (lot) it's for and which cost code — split over homes or codes when an invoice covers more than one. Sure ones
   are "Ready for QuickBooks"; the rest "Need review" with the reason, for the reviewers (the accountant and/or Chase), who get a bell
   notice. The accountant keys ready ones into QuickBooks and ticks "Entered". Corrections teach the hub each vendor's usual code.
   Everything is read and written through invoicesApi (staff token) — no security rule: the collections `invoices`,
   `invoice-batches` and `settings/invoices` are server-only, and PDFs live in Storage under invoices/ with a download-token url.
   ============================================================ */
const INV_MODEL = 'claude-opus-5-5';
const INV_PAGES_PER_CALL = 10;      // pages per Claude request (10 since item lines are read too); an invoice running across two requests is joined back together
// the cost codes the office uses (from Cost History); "labor" marks a subcontractor's work rather than material
const INV_CODES = { 5: 'Engineering', 10: 'Permits', 12: 'Excavation', 14: 'Footers/Found.', 16: 'Concrete', 30: 'Lumber', 32: 'Windows & Doors',
  34: 'Framing', 36: 'Shingles', 38: 'Insulation', 40: 'Siding/Fascia', 41: 'Railing', 42: 'Brick', 44: 'Spouting', 50: 'Plumbing', 51: 'Sprinklers',
  52: 'Heating', 54: 'Electrical', 55: 'Energy Star', 56: 'Drywall', 57: 'Special Stairs', 58: 'Trim', 59: 'Shelving/Mirrors', 60: 'Paint',
  70: 'Kitchen/Vanities', 71: 'Fireplace', 72: 'Flooring', 74: 'Appliances', 76: 'Driveway', 78: 'Landscape', 80: 'Utilities', 90: 'Miscellaneous', 91: 'Warranty',
  99: 'Personal' };
/* PERSONAL (owner, 2026-10-29: "add a cost code just called personal"): kept as 99 inside, shown and stamped as just "Personal";
   it doesn't need a home. A home NOT in the hub yet can be typed (houseId '' + houseLabel = the typed text). */
const INV_PERSONAL = 99;
const invKey = v=>String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\b(inc|llc|co|company|corp|the)\b/g, '').trim();
const invHomeLabel = j=>[j.community, j.lot ? 'Lot ' + j.lot : '', j.client].filter(Boolean).join(' · ') || 'A home';
/* RED STAMP (owner, 2026-10-26: "lot number and cost code written in red pretty big across the top of the invoice"): once an invoice
   is ready, a copy of its PDF is saved with "CL 98 - 40 Siding/Fascia" (one line per part, with the amount when split) in big red
   letters across the top of page 1 — that copy (stampUrl) is what the page shows and what gets printed / attached. The original stays. */
const invShortHome = j=>j ? [j.community, j.lot].filter(Boolean).join(' ') || invHomeLabel(j) : '?';
function invStampLines(inv, jobsById){
  const sp = inv.splits || [];
  return sp.map(s=>{
    const j = jobsById[s.houseId], home = j ? invShortHome(j) : String(s.houseLabel || '').trim();
    const t = s.code === INV_PERSONAL ? (home ? home + ' - ' : '') + 'PERSONAL'
      : `${home || '?'} - ${s.code || '?'} ${INV_CODES[s.code] || ''}${s.labor ? ' LABOR' : ''}`;
    return (sp.length > 1 ? t + '  $' + Number(s.amount || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : t)
      .replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
  });
}
async function invStamp(id, inv, jobsById){
  const { PDFDocument, StandardFonts, rgb, degrees } = require('pdf-lib');
  const bucket = admin.storage().bucket();
  const [bytes] = await bucket.file(inv.path).download();
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  const page = doc.getPage(0);
  const { width, height } = page.getSize(), rot = ((page.getRotation().angle % 360) + 360) % 360;
  // a page turned by the scanner: work in the page's upright frame, then map back
  const W = rot === 90 || rot === 270 ? height : width, H = rot === 90 || rot === 270 ? width : height;
  const lines = invStampLines(inv, jobsById);
  let size = 26;
  const widest = ()=>Math.max(...lines.map(t=>font.widthOfTextAtSize(t, size)));
  while(size > 10 && widest() > W - 40) size -= 1;
  const lh = size * 1.2, boxH = lines.length * lh + 14, top = H - 12;
  const map = (x, y)=>rot === 90 ? { x: width - y, y: x } : rot === 180 ? { x: width - x, y: height - y } : rot === 270 ? { x: y, y: height - x } : { x, y };
  const boxW = widest() + 24, bx = (W - boxW) / 2;
  const corner = map(bx, top - boxH);
  // the box is drawn in the upright frame: rotate it with the page
  page.drawRectangle({ x: corner.x, y: corner.y, width: boxW, height: boxH, rotate: degrees(rot), color: rgb(1, 1, 1), opacity: 0.85,
    borderColor: rgb(0.8, 0.07, 0.07), borderWidth: 2 });
  lines.forEach((t, i)=>{
    const tw = font.widthOfTextAtSize(t, size), p = map((W - tw) / 2, top - 7 - (i + 1) * lh + size * 0.25);
    page.drawText(t, { x: p.x, y: p.y, size, font, color: rgb(0.8, 0.07, 0.07), rotate: degrees(rot) });
  });
  /* LOT CHANGED (owner, 2026-11-18: "she just wants the lot to show down in the center in a red box so if she prints the pdf it's
     down where it catches her eye … say lot changed then the new lot number"): a red box in the middle of page 1. */
  const lotNow = invLotChanged(inv, jobsById);
  if(lotNow){
    const red = rgb(0.8, 0.07, 0.07), s1 = 22, t1 = 'LOT CHANGED';
    let s2 = 40; while(s2 > 14 && font.widthOfTextAtSize(lotNow, s2) > W - 80) s2 -= 1;
    const lw = Math.max(font.widthOfTextAtSize(t1, s1), font.widthOfTextAtSize(lotNow, s2)) + 50, lh2 = s1 + s2 + 34;
    const lx = (W - lw) / 2, ly = (H - lh2) / 2, lc = map(lx, ly);
    // see-through (red outline + red letters only) so the invoice's own numbers under it still show
    page.drawRectangle({ x: lc.x, y: lc.y, width: lw, height: lh2, rotate: degrees(rot), borderColor: red, borderWidth: 3 });
    [[t1, s1, ly + lh2 - 12 - s1 * 0.8], [lotNow, s2, ly + 12 + s2 * 0.2]].forEach(([t, s, y])=>{
      const p = map((W - font.widthOfTextAtSize(t, s)) / 2, y); page.drawText(t, { x: p.x, y: p.y, size: s, font, color: red, rotate: degrees(rot) }); });
  }
  // the invoice's note (owner, 2026-10-29): red text in a red-outlined box just under the stamp
  const note = invNoteText(inv.note);
  if(note){
    const nf = await doc.embedFont(StandardFonts.Helvetica), ns = 11, nlh = ns * 1.25;
    const nW = Math.min(W - 40, Math.max(boxW, 320)), inner = nW - 20, out = [];
    ('NOTE: ' + note).split('\n').forEach(para=>{ let cur = '';
      para.split(' ').forEach(w=>{ const t = cur ? cur + ' ' + w : w; if(nf.widthOfTextAtSize(t, ns) > inner && cur){ out.push(cur); cur = w; } else cur = t; });
      out.push(cur); });
    const shown = out.slice(0, 10); if(out.length > 10) shown[9] = shown[9].replace(/.{0,3}$/, '...');
    const nH = shown.length * nlh + 12, nx = (W - nW) / 2, ny = top - boxH - 6 - nH, nc = map(nx, ny);
    page.drawRectangle({ x: nc.x, y: nc.y, width: nW, height: nH, rotate: degrees(rot), color: rgb(1, 1, 1), opacity: 0.9,
      borderColor: rgb(0.8, 0.07, 0.07), borderWidth: 1.5 });
    const red = rgb(0.8, 0.07, 0.07), bw = font.widthOfTextAtSize('NOTE: ', ns);
    shown.forEach((t, i)=>{ const y = ny + nH - 6 - (i + 1) * nlh + ns * 0.3;
      if(i === 0){ const p = map(nx + 10, y); page.drawText('NOTE:', { x: p.x, y: p.y, size: ns, font, color: red, rotate: degrees(rot) }); t = t.slice(6); }
      const p = map(nx + 10 + (i === 0 ? bw : 0), y);
      page.drawText(t, { x: p.x, y: p.y, size: ns, font: nf, color: red, rotate: degrees(rot) }); });
  }
  const stampPath = `invoices/${id}-stamped.pdf`, token = crypto.randomUUID();
  await bucket.file(stampPath).save(Buffer.from(await doc.save()), { resumable: false, metadata: { contentType: 'application/pdf', metadata: { firebaseStorageDownloadTokens: token } } });
  return { stampPath, stampUrl: fileUrl(stampPath, token), stampText: invStampKey(inv, jobsById) };
}
// plain characters only (the PDF font has no curly quotes etc.)
const invNoteText = v=>String(v || '').replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2013\u2014]/g, '-')
  .replace(/\r/g, '').replace(/[^\x20-\x7e\n]/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
// what's on the stamp (a change re-stamps the PDF)
const invStampKey = (inv, jobsById)=>invStampLines(inv, jobsById).join(' / ') + (invNoteText(inv.note) ? ' | NOTE: ' + invNoteText(inv.note) : '')
  + (invLotChanged(inv, jobsById) ? ' | LOT CHANGED: ' + invLotChanged(inv, jobsById) : '');
/* Has the lot been changed? (1) homeChanged, set by a save that changed the invoice's home(s); (2) the PO / job line printed on the invoice
   names a lot ("AP#283", "JOB: CLIFFS 78", "Lot: CL-98", "AP67") that isn't one of its homes. Returns the new home(s) ("CL 28") or ''.
   Same reading as printedLots() in invoices.html. */
const INV_DEV_WORDS = { AP: 'AP', ALDEN: 'AP', CL: 'CL', CLIFFS: 'CL', CLIFF: 'CL', MM: 'MM', ML: 'ML', ET: 'ET', OS: 'OS', NG: 'NG', IM: 'IM' };
function invLotChanged(inv, jobsById){
  const sp = inv.splits || [];
  const here = sp.map(s=>{ const j = jobsById[s.houseId];
    return j ? { dev: String(j.community || '').toUpperCase(), lot: String(Number(j.lot)), label: invShortHome(j) } : { dev: '', lot: String(Number((String(s.houseLabel || '').match(/\d+/) || [''])[0])), label: String(s.houseLabel || '').trim() }; })
    .filter(h=>h.label);
  const labels = [...new Set(here.map(h=>h.label))].join(', ').replace(/[^\x20-\x7e]/g, ' ').slice(0, 60);
  if(!labels || sp.some(s=>s.code === INV_PERSONAL)) return '';
  if(inv.homeChanged && typeof inv.homeChanged === 'object' && inv.homeChanged.to) return labels;
  const said = [], re = /\b(AP|CL|MM|ML|ET|OS|NG|IM|ALDEN|CLIFFS?)(?![a-z])\s*(?:PLACE\s*)?[-#:]?\s*(?:LOT\s*)?#?\s*(\d{1,4})\b|\bLOT\s*[:#]?\s*(?:(AP|CL|MM|ML|ET|OS|NG|IM)\s*[-#]?\s*)?(\d{1,4})\b/gi;
  let m; while((m = re.exec(String(inv.poJob || '')))) said.push({ dev: INV_DEV_WORDS[String(m[1] || m[3] || '').toUpperCase()] || '', lot: String(Number(m[2] || m[4])) });
  if(!said.length || here.every(h=>!h.lot || h.lot === 'NaN')) return '';
  return said.some(p=>here.some(h=>h.lot === p.lot && (!p.dev || !h.dev || p.dev === h.dev))) ? '' : labels;
}
async function invSettings(){ const d = await db.collection('settings').doc('invoices').get(); return d.exists ? d.data() : {}; }
// is an invoice complete enough to go straight to the accountant?
function invCheck(inv, jobsById){
  const why = [];
  const splits = inv.splits || [];
  if(!splits.length) why.push('No home or cost code yet');
  splits.forEach(s=>{ if(!(s.houseId && jobsById[s.houseId]) && !String(s.houseLabel || '').trim() && s.code !== INV_PERSONAL) why.push('Which home?'); if(!INV_CODES[s.code]) why.push('Which cost code?'); });
  const sum = splits.reduce((t, s)=>t + (Number(s.amount) || 0), 0);
  if(splits.length && Math.abs(sum - (Number(inv.total) || 0)) > 0.99) why.push('The split amounts don\'t add up to the total');
  return [...new Set(why)];
}
// item lines (owner, 2026-10-26: track what recurring items cost, e.g. a jump in an exterior door model's price)
const INV_LINES_SCHEMA = { type: 'array', items: { type: 'object', additionalProperties: false, required: ['item', 'sku', 'date', 'qty', 'unit', 'unitPrice', 'amount'],
  properties: { item: { type: 'string' }, date: { type: 'string' }, sku: { type: 'string' }, qty: { type: 'number' }, unit: { type: 'string' }, unitPrice: { type: 'number' }, amount: { type: 'number' } } } };
const INV_LINES_RULE = `- lines: every product or service line as printed, in order (NOT tax, freight/delivery/fuel, subtotal or total lines, and not
  deposits/payments). item = the description as printed (fix obvious scan errors only); sku = the item / model / part number column
  ('' if none); date = the line's own date as YYYY-MM-DD when the line has one (service / equipment bills often do), else '';
  qty; unit (EA, LF, PC, SQ, BF, HR… as printed, '' if none); unitPrice = price per unit before tax; amount = the line's
  extended amount. A subcontractor bill with one lump sum is one line. A handwritten bill: read what you can.`;
const INV_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['invoices'],
  properties: { invoices: { type: 'array', items: {
    type: 'object', additionalProperties: false,
    required: ['firstPage', 'lastPage', 'continuesPrevious', 'isInvoice', 'vendor', 'invoiceNumber', 'invoiceDate', 'total', 'poJob', 'shipTo', 'splits', 'lines', 'sure', 'questions'],
    properties: {
      firstPage: { type: 'integer' }, lastPage: { type: 'integer' },
      continuesPrevious: { type: 'boolean' }, isInvoice: { type: 'boolean' },
      vendor: { type: 'string' }, invoiceNumber: { type: 'string' }, invoiceDate: { type: 'string' }, total: { type: 'number' },
      poJob: { type: 'string' }, shipTo: { type: 'string' },
      splits: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['homeId', 'homeLabel', 'code', 'labor', 'amount', 'why'],
        properties: { homeId: { type: 'string' }, homeLabel: { type: 'string' }, code: { type: 'integer' }, labor: { type: 'boolean' }, amount: { type: 'number' }, why: { type: 'string' } } } },
      lines: INV_LINES_SCHEMA,
      sure: { type: 'boolean' }, questions: { type: 'array', items: { type: 'string' } },
    } } } },
};
const INV_RULES = `You read scanned invoices for Alden Homes, a home builder in Lebanon, PA. The pages are one week's invoices scanned together
(supplier bills and subcontractor bills), in any order. For each invoice return one entry:
- firstPage / lastPage: the page numbers in THIS document (1-based). An invoice can run over several pages; a remittance stub, terms page or
  back of a page belongs to the invoice it came with. If the first page(s) here clearly continue an invoice that started before this
  document, return them as an entry with continuesPrevious true (with whatever fields you can read). A page that isn't an invoice (a
  statement, a blank page, a cover sheet) gets its own entry with isInvoice false.
- vendor (who sent the bill), invoiceNumber, invoiceDate as YYYY-MM-DD ('' if not shown), total = the amount due on this invoice
  including tax, poJob = whatever the PO / job / lot / reference fields say, shipTo = the ship-to or job address.
- splits: which home and cost code the money goes to. homeId MUST be an id from the homes list (or '' if you can't tell). Match by the
  job / PO / lot fields ("CLIFFS 98", "CL-98", "AP#422", "Lot 73"), development names (AP = Alden Place, CL = The Cliffs), the ship-to
  street address, or the buyer's name. code MUST be one of the cost code numbers listed. labor = true for a subcontractor's work /
  installation, false for materials and supplies. Usually one split for the whole total. Split only when the invoice clearly covers more
  than one home or clearly different cost codes; the split amounts must add up to the total (put tax, fuel and delivery charges with
  the main item). why = a few words on how you decided. homeLabel = '' when homeId is set; when homeId is '' because the job is a
  worker's own house or a job not in the homes list, homeLabel = the name written on the invoice for it ("Zook", "Louie's son").
- SIGNATURE CUSTOM CABINETRY sends a plain list with NO letterhead: columns Inv. Date | Invoice | Description | Due Date | Disc. Date |
  Disc. | Amount, invoice numbers like 75886.01.00-IN, descriptions like "CL 113: KITCHEN UPPERS" (development + lot, then the room).
  That page IS invoices (isInvoice true), vendor "Signature Custom Cabinetry". Group the rows by the number before the first dot
  (75886.01, 75886.02 … = invoice 75886) and return ONE entry per group, all with this page as firstPage / lastPage:
  invoiceNumber = that number (75886), invoiceDate = the rows' Inv. Date, total = the sum of the group's Amount column (ignore the
  discount columns), lines = one line per row (item = the description after the colon, sku = the row's full number, amount), one split
  for the home in the description, code 70, labor false. A row naming a person instead of a development + lot ("Zook: UPSTAIRS BATH",
  "OS 150 LOUIE'S SON: KITCHEN") is a worker's own house: homeId '', homeLabel = that name, code 90 (Miscellaneous). Handwriting,
  circles and check marks on the page don't change anything.
- sure: true only when you are confident about every home and cost code. Otherwise false, and questions = short plain questions for
  the office ("Which lot is this for? No lot or address on it.", "Lumber or Trim?").
${INV_LINES_RULE}
Use the vendor habits list when it applies, but the invoice itself wins.`;
// keep a line list tidy for storing
const invLines = ls=>(Array.isArray(ls) ? ls : []).slice(0, 200).map(l=>{ const n = v=>Math.round((Number(v) || 0) * 10000) / 10000;
  return { item: String(l.item || '').slice(0, 200), sku: String(l.sku || '').slice(0, 60), ...(/^\d{4}-\d{2}-\d{2}$/.test(l.date || '') ? { date: l.date } : {}), qty: n(l.qty), unit: String(l.unit || '').slice(0, 12),
    unitPrice: n(l.unitPrice), amount: Math.round((Number(l.amount) || 0) * 100) / 100 }; }).filter(l=>l.item || l.sku);
// an older invoice read before lines were kept: read just its lines from its own PDF
async function invReadLines(inv){
  const sdk = require('@anthropic-ai/sdk');
  const Anthropic = sdk.Anthropic || sdk.default || sdk;
  const client = aiClient();
  const [bytes] = await admin.storage().bucket().file(inv.path).download();
  const request = { model: INV_MODEL, max_tokens: 16000,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: { type: 'object', additionalProperties: false, required: ['lines'], properties: { lines: INV_LINES_SCHEMA } } } },
    system: 'You read one scanned invoice for Alden Homes, a home builder, and list its item lines.\n' + INV_LINES_RULE,
    messages: [{ role: 'user', content: [
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: Buffer.from(bytes).toString('base64') } },
      { type: 'text', text: "List this invoice's item lines." } ] }] };
  const msg = await client.messages.stream(request).finalMessage();
  if(msg.stop_reason === 'refusal' || msg.stop_reason === 'max_tokens') throw new Error('lines: ' + msg.stop_reason);
  return invLines(JSON.parse(msg.content.filter(b=>b.type === 'text').map(b=>b.text).join('')).lines);
}
async function invReadChunk(client, Anthropic, pdfBytes, facts){
  const request = {
    model: INV_MODEL, max_tokens: 32000,
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: INV_SCHEMA } },
    system: [{ type: 'text', text: INV_RULES, cache_control: { type: 'ephemeral' } }, { type: 'text', text: facts }],
    messages: [{ role: 'user', content: [
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: Buffer.from(pdfBytes).toString('base64') } },
      { type: 'text', text: 'Here are the scanned pages. List every invoice (and every non-invoice page) as described.' } ] }],
  };
  let msg;
  try{ msg = await client.beta.messages.stream({ ...request, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }).finalMessage(); }
  catch(err){
    if(!(err instanceof Anthropic.BadRequestError)) throw err;
    logger.warn('Invoices: fallback option not accepted, continuing without it', { message: err.message });
    msg = await client.messages.stream(request).finalMessage();
  }
  if(msg.stop_reason === 'refusal') throw new Error('The reader declined these pages');
  if(msg.stop_reason === 'max_tokens') throw new Error('Too many invoices in one go — try a smaller scan');
  const text = msg.content.filter(b=>b.type === 'text').map(b=>b.text).join('');
  const out = JSON.parse(text);
  return { invoices: Array.isArray(out.invoices) ? out.invoices : [], usage: msg.usage };
}
async function invProcessBatch(batchId){
  const ref = db.collection('invoice-batches').doc(batchId);
  const batch = (await ref.get()).data();
  if(!batch || batch.status === 'done') return;
  await ref.update({ status: 'reading', startedAt: new Date().toISOString(), error: '' });
  try{
    const { PDFDocument } = require('pdf-lib');
    const sdk = require('@anthropic-ai/sdk');
    const Anthropic = sdk.Anthropic || sdk.default || sdk;
    const client = aiClient();
    const bucket = admin.storage().bucket();
    const [bytes] = await bucket.file(batch.path).download();
    const src = await PDFDocument.load(bytes, { ignoreEncryption: true });
    const pageCount = src.getPageCount();
    // what the reader needs to know: the homes, the cost codes, each vendor's usual code
    const [jobsSnap, settings] = await Promise.all([db.collection('jobs').get(), invSettings()]);
    const jobs = {}; jobsSnap.docs.forEach(d=>{ jobs[d.id] = d.data(); });
    const homes = Object.entries(jobs).map(([id, j])=>`${id} | ${j.community || ''} ${j.lot || ''} | ${j.address || ''} | ${j.client || ''} | ${j.model || ''}${j.settle ? ' | settles ' + j.settle : ''}`).join('\n');
    const habits = Object.values(settings.vendors || {}).filter(v=>v && v.code).sort((a, b)=>(b.n || 0) - (a.n || 0)).slice(0, 200)
      .map(v=>`${v.name}: usually ${v.code} ${INV_CODES[v.code] || ''}${v.labor ? ' (labor)' : ''}`).join('\n');
    const facts = `Homes (id | development lot | address | buyer | model):\n${homes}\n\nCost codes:\n${Object.entries(INV_CODES).map(([c, n])=>c + ' ' + n).join('\n')}\n\nVendor habits:\n${habits || '(none yet)'}`;
    // read the pages a chunk at a time; entries are kept in page order with absolute page numbers
    const found = [];
    for(let start = 0; start < pageCount; start += INV_PAGES_PER_CALL){
      const end = Math.min(pageCount, start + INV_PAGES_PER_CALL);
      const part = await PDFDocument.create();
      (await part.copyPages(src, Array.from({ length: end - start }, (_, i)=>start + i))).forEach(p=>part.addPage(p));
      const { invoices } = await invReadChunk(client, Anthropic, await part.save(), facts);
      invoices.forEach(x=>{
        const a = Math.max(1, Math.min(end - start, x.firstPage | 0)), b = Math.max(a, Math.min(end - start, x.lastPage | 0));
        const e = { ...x, firstPage: start + a, lastPage: start + b };
        const prev = found[found.length - 1];
        if(x.continuesPrevious && prev && prev.isInvoice){ prev.lastPage = Math.max(prev.lastPage, e.lastPage); if(!prev.total && e.total) prev.total = e.total; prev.lines = [...(prev.lines || []), ...(x.lines || [])]; return; }
        found.push(e);
      });
      await ref.update({ progress: end, pages: pageCount });
    }
    // each invoice becomes its own PDF and record
    const settingsReviewers = Array.isArray(settings.reviewers) ? settings.reviewers : [];
    const now = new Date().toISOString();
    let made = 0, review = 0, skipped = 0;
    for(const x of found){
      // a page the reader thinks isn't an invoice is NOT dropped any more (owner, 2026-11-18: Signature's list page vanished): it
      // comes in as "To review" so a person decides (fill it in, or Remove it)
      if(!x.isInvoice){ skipped++; x.splits = []; x.sure = false; x.lines = x.lines || [];
        x.questions = ['The reader didn\'t think this page is an invoice (a statement, cover sheet or blank page?). If it is one, fill it in; if not, press Remove.']; }
      const one = await PDFDocument.create();
      (await one.copyPages(src, Array.from({ length: x.lastPage - x.firstPage + 1 }, (_, i)=>x.firstPage - 1 + i))).forEach(p=>one.addPage(p));
      const docRef = db.collection('invoices').doc();
      const path = `invoices/${docRef.id}.pdf`, token = crypto.randomUUID();
      await bucket.file(path).save(Buffer.from(await one.save()), { resumable: false, metadata: { contentType: 'application/pdf', metadata: { firebaseStorageDownloadTokens: token } } });
      const splits = (x.splits || []).map(s=>({ houseId: jobs[s.homeId] ? s.homeId : '', houseLabel: jobs[s.homeId] ? invHomeLabel(jobs[s.homeId]) : String(s.homeLabel || '').trim().slice(0, 80),
        code: INV_CODES[s.code] ? s.code : 0, labor: !!s.labor, amount: Math.round((Number(s.amount) || 0) * 100) / 100, why: String(s.why || '').slice(0, 200) }));
      const inv = { batchId, pages: [x.firstPage, x.lastPage], path, url: fileUrl(path, token),
        vendor: String(x.vendor || '').slice(0, 120), number: String(x.invoiceNumber || '').slice(0, 60),
        date: /^\d{4}-\d{2}-\d{2}$/.test(x.invoiceDate || '') ? x.invoiceDate : '', total: Math.round((Number(x.total) || 0) * 100) / 100,
        poJob: String(x.poJob || '').slice(0, 200), shipTo: String(x.shipTo || '').slice(0, 200), splits, lines: invLines(x.lines),
        questions: (x.questions || []).map(q=>String(q).slice(0, 200)).slice(0, 6), aiSure: !!x.sure, createdAt: now };
      const why = invCheck(inv, jobs);
      inv.status = x.sure && !why.length ? 'ready' : 'review';
      inv.reasons = inv.status === 'review' ? [...new Set([...why, ...inv.questions])] : [];
      inv.reviewers = inv.status === 'review' ? settingsReviewers : [];
      if(inv.status === 'ready') Object.assign(inv, await invStamp(docRef.id, inv, jobs).catch(err=>{ logger.warn('Invoice stamp failed', { error: String(err) }); return {}; }));
      await docRef.set(inv);
      made++; if(inv.status === 'review') review++;
    }
    await ref.update({ status: 'done', doneAt: new Date().toISOString(), invoices: made, review, skipped, pages: pageCount, progress: pageCount });
    // the reviewers hear about it once per scan (bell; the email says the same)
    if(review && settingsReviewers.length){
      await db.collection('notes').add({ houseId: '', houseLabel: 'Invoices', kind: 'invReview',
        text: `${review} invoice${review === 1 ? ' needs' : 's need'} a look from "${batch.name || 'the scan'}" (${made} read in all).`,
        by: { uid: '', name: 'Invoices' }, mentions: settingsReviewers, at: new Date().toISOString(), readBy: {} });
    }
    logger.info('Invoice scan read', { batchId, pages: pageCount, made, review, skipped });
  } catch(err){
    logger.error('Invoice scan failed', { batchId, error: String(err) });
    await ref.update({ status: 'error', error: String(err && err.message || err).slice(0, 300) });
  }
}
if(ASSISTANT_ON) exports.onInvoiceBatch = onDocumentCreated({ document: 'invoice-batches/{batchId}', timeoutSeconds: 540, memory: '1GiB', secrets: [ANTHROPIC_API_KEY] },
  async event=>{ await invProcessBatch(event.params.batchId); });
exports.invoicesApi = onRequest({ cors: ALLOWED_ORIGINS, maxInstances: 10, timeoutSeconds: 120, memory: '1GiB', secrets: [ANTHROPIC_API_KEY] }, async (req, res)=>{
  if(req.method !== 'POST'){ res.status(405).json({ error: 'method' }); return; }
  try{
    const who = await staffFromRequest(req);
    if(!who){ res.status(401).json({ error: 'sign-in' }); return; }
    if(!(await hubAccess(who)).can('invoices')){ res.status(403).json({ error: 'access' }); return; }
    const b = req.body || {}, now = new Date().toISOString();
    const by = String(who.name || String(who.email || '').split('@')[0] || 'Someone').slice(0, 60);
    if(b.action === 'list'){
      const [inv, bat, settings] = await Promise.all([db.collection('invoices').orderBy('createdAt', 'desc').limit(1500).get(),
        db.collection('invoice-batches').orderBy('at', 'desc').limit(15).get(), invSettings()]);
      res.json({ invoices: inv.docs.map(d=>({ id: d.id, ...d.data() })), batches: bat.docs.map(d=>({ id: d.id, ...d.data() })),
        reviewers: settings.reviewers || [], accountants: settings.accountants || [], lastAlert: settings.lastAlert || null, codes: INV_CODES, reading: ASSISTANT_ON });
      return;
    }
    if(b.action === 'upload'){
      // one scanned PDF (sent as base64); the reading starts by itself (onInvoiceBatch)
      if(!ASSISTANT_ON){ res.status(503).json({ error: 'reader-off' }); return; }
      const bytes = Buffer.from(String(b.data || ''), 'base64');
      if(bytes.length < 500 || bytes.slice(0, 5).toString() !== '%PDF-'){ res.status(400).json({ error: 'pdf' }); return; }
      const ref = db.collection('invoice-batches').doc(), path = `invoices/scans/${ref.id}.pdf`;
      await admin.storage().bucket().file(path).save(bytes, { resumable: false, metadata: { contentType: 'application/pdf' } });
      await ref.set({ name: String(b.name || 'Scan').slice(0, 120), path, size: bytes.length, status: 'waiting', at: now, by });
      res.json({ id: ref.id });
      return;
    }
    if(b.action === 'retry'){
      const ref = db.collection('invoice-batches').doc(String(b.id || '-')), d = await ref.get();
      if(!d.exists || d.data().status !== 'error'){ res.status(400).json({ error: 'batch' }); return; }
      // a fresh batch record for the same file starts the reading again (onInvoiceBatch); the failed one is marked as retried
      const nb = db.collection('invoice-batches').doc();
      await nb.set({ ...d.data(), status: 'waiting', error: '', progress: 0, at: now, by, retryOf: ref.id });
      await ref.update({ status: 'retried' });
      res.json({ id: nb.id });
      return;
    }
    if(b.action === 'rereadPages'){
      // some pages of an earlier scan read again as their own small scan (2026-11-18: a page that was dropped as "not an invoice")
      if(!ASSISTANT_ON){ res.status(503).json({ error: 'reader-off' }); return; }
      const d = await db.collection('invoice-batches').doc(String(b.id || '-')).get();
      const want = (Array.isArray(b.pages) ? b.pages : []).map(Number).filter(n=>Number.isInteger(n) && n > 0).slice(0, 40);
      if(!d.exists || !d.data().path || !want.length){ res.status(400).json({ error: 'batch' }); return; }
      const { PDFDocument } = require('pdf-lib');
      const [bytes] = await admin.storage().bucket().file(d.data().path).download();
      const src = await PDFDocument.load(bytes), count = src.getPageCount(), keep = want.filter(n=>n <= count);
      if(!keep.length){ res.status(400).json({ error: 'pages' }); return; }
      const part = await PDFDocument.create();
      (await part.copyPages(src, keep.map(n=>n - 1))).forEach(p=>part.addPage(p));
      const nb = db.collection('invoice-batches').doc(), path = `invoices/scans/${nb.id}.pdf`, out = Buffer.from(await part.save());
      await admin.storage().bucket().file(path).save(out, { resumable: false, metadata: { contentType: 'application/pdf' } });
      await nb.set({ name: `${d.data().name || 'Scan'} p. ${keep.join(', ')}`.slice(0, 120), path, size: out.length, status: 'waiting', at: now, by, fromBatch: d.id, fromPages: keep });
      res.json({ id: nb.id });
      return;
    }
    if(b.action === 'save'){
      // a person's corrections; "ready" sends it to the accountant, "entered" = keyed into QuickBooks
      const ref = db.collection('invoices').doc(String(b.id || '-')), d = await ref.get();
      if(!d.exists){ res.status(404).json({ error: 'invoice' }); return; }
      const old = d.data(), jobsSnap = await db.collection('jobs').get();
      const jobs = {}; jobsSnap.docs.forEach(x=>{ jobs[x.id] = x.data(); });
      const num = v=>Math.round((Number(v) || 0) * 100) / 100, cut = (v, n)=>String(v == null ? '' : v).slice(0, n);
      const up = { updatedAt: now, updatedBy: by };
      ['vendor', 'number', 'poJob', 'note'].forEach(f=>{ if(b[f] !== undefined) up[f] = cut(b[f], f === 'note' ? 600 : 160); });
      if(b.date !== undefined) up.date = /^\d{4}-\d{2}-\d{2}$/.test(b.date) ? b.date : '';
      if(b.total !== undefined) up.total = num(b.total);
      if(Array.isArray(b.splits)) up.splits = b.splits.slice(0, 20).map(s=>({ houseId: jobs[s.houseId] ? s.houseId : '', houseLabel: jobs[s.houseId] ? invHomeLabel(jobs[s.houseId]) : cut(String(s.houseLabel || '').trim(), 80),
        code: INV_CODES[s.code] ? Number(s.code) : 0, labor: !!s.labor, amount: num(s.amount), why: cut(s.why, 200),
        // which item lines this part was split by (indexes into the invoice's lines), when split by lines
        lines: Array.isArray(s.lines) ? s.lines.filter(n=>Number.isInteger(n) && n >= 0 && n < 200).slice(0, 200) : [] }));
      if(Array.isArray(b.reviewers)) up.reviewers = b.reviewers.filter(x=>typeof x === 'string').slice(0, 10);
      /* LOT CHANGED (owner, 2026-11-18: the accountant "would love it to show up in the middle of the page … so she doesn't miss it when
         she's in a groove entering cost codes"): when a save changes which home(s) the invoice goes to, keep homeChanged = { from (what
         the reader / first save had), to, by, at }; changed back to where it started → cleared. */
      if(up.splits){
        const homesOf = sp=>[...new Set((sp || []).map(s=>(s.houseId && jobs[s.houseId] ? [jobs[s.houseId].community, jobs[s.houseId].lot].filter(Boolean).join(' ') : String(s.houseLabel || '').trim())).filter(Boolean))].sort().join(', ');
        const before = homesOf(old.splits), after = homesOf(up.splits), from = old.homeChanged ? old.homeChanged.from : before;
        if(after !== before && before){
          up.homeChanged = after === from ? admin.firestore.FieldValue.delete() : { from, to: after, by, at: now };
        }
      }
      const merged = { ...old, ...up };
      if(b.status === 'ready'){
        const why = invCheck(merged, jobs);
        if(why.length){ res.status(409).json({ error: 'incomplete', why }); return; }
        up.status = 'ready'; up.reasons = []; up.checkedBy = by; up.checkedAt = now;
        // learn the vendor's usual cost code from what a person settled on (one-code invoices only)
        const codes = [...new Set(merged.splits.map(s=>s.code + (s.labor ? 'L' : '')))];
        if(merged.vendor && codes.length === 1){
          const k = invKey(merged.vendor);
          if(k) await db.collection('settings').doc('invoices').set({ vendors: { [k]: { name: merged.vendor, code: merged.splits[0].code, labor: !!merged.splits[0].labor, n: admin.firestore.FieldValue.increment(1), at: now } } }, { merge: true });
        }
      } else if(b.status === 'review'){ up.status = 'review'; up.reasons = [cut(b.reason || 'Sent back for a look', 200)]; }
      else if(b.status === 'entered'){ if(old.status !== 'ready'){ res.status(409).json({ error: 'not-ready' }); return; } up.status = 'entered'; up.enteredBy = by; up.enteredAt = now; }
      else if(b.status === 'unentered'){ up.status = 'ready'; up.enteredBy = ''; up.enteredAt = ''; }
      // ready (or changed while ready / entered): put the red lot + cost code on a fresh copy of the PDF
      const after = { ...merged, ...up };
      if(after.status === 'ready' || after.status === 'entered'){
        const text = invStampKey(after, jobs);
        if(text !== old.stampText || !old.stampUrl) Object.assign(up, await invStamp(ref.id, after, jobs).catch(err=>{ logger.warn('Invoice stamp failed', { error: String(err) }); return {}; }));
      }
      await ref.update(up);
      // a reviewer added by hand hears about it
      const added = (up.reviewers || []).filter(x=>!(old.reviewers || []).includes(x) && x !== who.uid);
      if(added.length) await db.collection('notes').add({ houseId: '', houseLabel: 'Invoices', kind: 'invReview', invoiceId: ref.id,
        text: `Please look at ${merged.vendor || 'an invoice'}${merged.number ? ' #' + merged.number : ''}${merged.total ? ' ($' + Number(merged.total).toLocaleString('en-US', { minimumFractionDigits: 2 }) + ')' : ''}.`,
        by: { uid: who.uid, name: by }, mentions: added, at: now, readBy: {} });
      res.json({ invoice: { id: ref.id, ...(await ref.get()).data() } });
      return;
    }
    if(b.action === 'printPack'){
      // owner, 2026-10-26: "print selected … with the red stamps on it" — the ticked invoices (stamped copies) joined into one PDF,
      // in the order given. One file per person (replaced each time), so print files don't pile up.
      const ids = (Array.isArray(b.ids) ? b.ids : []).filter(x=>typeof x === 'string').slice(0, 200);
      if(!ids.length){ res.status(400).json({ error: 'ids' }); return; }
      const { PDFDocument } = require('pdf-lib');
      const bucket = admin.storage().bucket(), out = await PDFDocument.create();
      const docs = await Promise.all(ids.map(id=>db.collection('invoices').doc(id).get()));
      for(const d of docs){
        if(!d.exists) continue;
        const [bytes] = await bucket.file(d.data().stampPath || d.data().path).download();
        const src = await PDFDocument.load(bytes, { ignoreEncryption: true });
        (await out.copyPages(src, src.getPageIndices())).forEach(p=>out.addPage(p));
      }
      if(!out.getPageCount()){ res.status(404).json({ error: 'none' }); return; }
      const p = `invoices/print/${who.uid}.pdf`, token = crypto.randomUUID();
      await bucket.file(p).save(Buffer.from(await out.save()), { resumable: false, metadata: { contentType: 'application/pdf', cacheControl: 'no-store', metadata: { firebaseStorageDownloadTokens: token } } });
      res.json({ url: fileUrl(p, token), pages: out.getPageCount() });
      return;
    }
    if(b.action === 'stamp'){
      const ref = db.collection('invoices').doc(String(b.id || '-')), d = await ref.get();
      if(!d.exists){ res.status(404).json({ error: 'invoice' }); return; }
      const jobsSnap = await db.collection('jobs').get(); const jobs = {}; jobsSnap.docs.forEach(x=>{ jobs[x.id] = x.data(); });
      const up = await invStamp(ref.id, d.data(), jobs);
      await ref.update(up);
      res.json(up);
      return;
    }
    if(b.action === 'readLines'){
      // item lines for an invoice read before they were kept (the page asks for these one by one)
      if(!ASSISTANT_ON){ res.status(503).json({ error: 'reader-off' }); return; }
      const ref = db.collection('invoices').doc(String(b.id || '-')), d = await ref.get();
      if(!d.exists){ res.status(404).json({ error: 'invoice' }); return; }
      const lines = await invReadLines(d.data());
      await ref.update({ lines });
      res.json({ lines });
      return;
    }
    if(b.action === 'remove'){
      // a page read as an invoice by mistake, or a duplicate
      const ref = db.collection('invoices').doc(String(b.id || '-')), d = await ref.get();
      if(!d.exists){ res.json({ ok: true }); return; }
      if(d.data().status === 'entered'){ res.status(409).json({ error: 'entered' }); return; }
      await admin.storage().bucket().file(d.data().path).delete().catch(()=>{});
      if(d.data().stampPath) await admin.storage().bucket().file(d.data().stampPath).delete().catch(()=>{});
      await ref.delete();
      res.json({ ok: true });
      return;
    }
    if(b.action === 'settings'){
      const list = v=>(Array.isArray(v) ? v : []).filter(x=>typeof x === 'string').slice(0, 10), up = {};
      if(b.reviewers !== undefined) up.reviewers = list(b.reviewers);
      if(b.accountants !== undefined) up.accountants = list(b.accountants);
      await db.collection('settings').doc('invoices').set(up, { merge: true });
      res.json(up);
      return;
    }
    /* ALERT THE ACCOUNTANT (owner, 2026-10-29): the reviewer (Chase) presses "Alert accountant for review" on the Ready tab when he's
       done → bell + email (note kind invReady) to the people in settings/invoices.accountants. */
    if(b.action === 'alertAccountant'){
      const settings = await invSettings(), to = (settings.accountants || []).filter(Boolean);
      if(!to.length){ res.status(409).json({ error: 'no-accountant' }); return; }
      const ready = await db.collection('invoices').where('status', '==', 'ready').get();
      const n = ready.size, sum = ready.docs.reduce((t, d)=>t + (Number(d.data().total) || 0), 0);
      const msg = String(b.message || '').trim().slice(0, 600);
      const text = `${by} has finished reviewing invoices. ${n} ${n === 1 ? 'is' : 'are'} ready to enter in QuickBooks${n ? ' ($' + sum.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ')' : ''}.${msg ? '\n\n' + msg : ''}`;
      await db.collection('notes').add({ houseId: '', houseLabel: 'Invoices', kind: 'invReady', count: n, text, by: { uid: who.uid, name: by }, mentions: to, at: now, readBy: {} });
      const lastAlert = { by, at: now, n };
      await db.collection('settings').doc('invoices').set({ lastAlert }, { merge: true });
      res.json({ ok: true, n, lastAlert });
      return;
    }
    res.status(400).json({ error: 'action' });
  } catch(err){
    logger.error('invoicesApi failed', { action: (req.body || {}).action, error: String(err) });
    res.status(500).json({ error: 'server' });
  }
});

/* ============================================================
   onNoteCreated — someone was @mentioned in a note on a home.
   Email each person mentioned, at the address they sign in to the hub with.
   (The "emails to subs" switch on Admin Settings doesn't affect this — these go to staff.)
   ============================================================ */
if(EMAIL_ON) exports.onNoteCreated = onDocumentCreated({ document: 'notes/{noteId}', secrets: [GMAIL_APP_PASSWORD] }, async event=>{
  const note = event.data.data();
  const author = (note.by && note.by.uid) || '';
  const uids = [...new Set(Array.isArray(note.mentions) ? note.mentions : [])].filter(uid=>uid && uid !== author);
  if(!uids.length) return;
  if(note.kind === 'costOver' || note.kind === 'buyerSeen') return;   // cost-code and "the buyer opened it" notices are bell only (owner's choice)

  const nodemailer = require('nodemailer');
  const transport = nodemailer.createTransport({ service: 'gmail', auth: { user: MAIL_USER.value(), pass: GMAIL_APP_PASSWORD.value().replace(/\s+/g, '') } });
  const from = `"Alden Homes Hub" <${MAIL_USER.value()}>`;
  const who = (note.by && note.by.name) || 'Someone';
  const house = note.houseLabel || 'a home';
  const site = 'https://aldenhomes.github.io/AldenHomesHUB/';
  // A staff note opens the home; something from a sub opens that job on the schedule,
  // which is where another vendor can be picked.
  const fromSub = ['subDeclined', 'subNote', 'subWaiting'].includes(note.kind);
  // a punch list item (a note with todo: true) given to someone opens the punch list
  const link = note.kind === 'invReview' ? `${site}invoices.html${note.invoiceId ? '?open=' + encodeURIComponent(note.invoiceId) : ''}`
    : note.kind === 'invReady' ? `${site}invoices.html?tab=ready`
    : note.kind === 'selPrice' ? `${site}selections.html?open=${encodeURIComponent(note.sheetId || '')}`
    : note.kind === 'permitsNeeded' ? `${site}house.html?id=${encodeURIComponent(note.houseId || '')}#permitsCard`
    : note.kind === 'serviceNew' ? `${site}service.html?open=${encodeURIComponent(note.requestId || '')}`
    : note.todo ? `${site}punch.html?item=${encodeURIComponent(event.params.noteId)}`
    : fromSub ? `${site}construction.html?house=${encodeURIComponent(note.houseId || '')}&task=${encodeURIComponent(note.taskId || '')}`
    : `${site}house.html?id=${encodeURIComponent(note.houseId || '')}#notes`;
  const where = note.houseId ? ` for <strong>${esc(house)}</strong>` : '';
  // a punch list item can be high priority and can have a date it's needed by
  const urgent = note.priority === 'high';
  const dueBy = /^\d{4}-\d{2}-\d{2}$/.test(note.due || '') ? `, needed by ${niceDate(note.due)}` : '';
  const wording = note.todo ? { heading: urgent ? 'High priority punch list item' : 'Punch list item for you', subject: `${urgent ? 'HIGH PRIORITY — ' : ''}Punch list: ${String(note.text || '').slice(0, 60)}`, lead: `<strong>${esc(who)}</strong> added a ${urgent ? '<strong style="color:#b3452f;">high priority</strong> ' : ''}punch list item for you${where}${esc(dueBy)}:`, plain: `${who} added a ${urgent ? 'HIGH PRIORITY ' : ''}punch list item for you${note.houseId ? ' for ' + house : ''}${dueBy}:`, button: 'Open the punch list' } : {
    subDeclined: { heading: 'A sub declined a job', subject: `Declined: ${who} on ${house}`, lead: `<strong>${esc(who)}</strong> declined a job on <strong>${esc(house)}</strong>:`, plain: `${who} declined a job on ${house}:`, button: 'Open this job' },
    subNote: { heading: 'Note from a sub', subject: `Note from ${who} on ${house}`, lead: `<strong>${esc(who)}</strong> sent a note about <strong>${esc(house)}</strong>:`, plain: `${who} sent a note about ${house}:`, button: 'Open this job' },
    serviceNew: { heading: 'New service request', subject: `New service request: ${house}`, lead: `<strong>${esc(who)}</strong> ${note.by && note.by.uid ? 'added' : 'sent in'} a service request for <strong>${esc(house)}</strong>:`, plain: `${who} ${note.by && note.by.uid ? 'added' : 'sent in'} a service request for ${house}:`, button: 'Open the request' },
    permitsNeeded: { heading: 'Permits needed', subject: `Permits needed: ${house}`, lead: `<strong>${esc(house)}</strong> is signed and ready to go:`, plain: `${house} is signed and ready to go:`, button: 'Open the home' },
    invReview: { heading: 'Invoices to review', subject: 'Invoices to review', lead: `<strong>${esc(who)}</strong>:`, plain: `${who}:`, button: 'Open Invoices' },
    invReady: { heading: 'Invoices ready for QuickBooks', subject: `Invoices ready for QuickBooks${note.count ? ' (' + note.count + ')' : ''}`, lead: 'From the Invoices app:', plain: 'From the Invoices app:', button: 'Open the Ready list' },
    selPrice: { heading: 'A price is needed', subject: `Price needed: ${house}`, lead: `<strong>${esc(who)}</strong> needs a price from you on a selection sheet (<strong>${esc(house)}</strong>):`, plain: `${who} needs a price from you on a selection sheet (${house}):`, button: 'Open the selection sheet' },
    subWaiting: { heading: 'Still waiting on a sub', subject: `Still waiting on an answer — ${house}`, lead: `A job on <strong>${esc(house)}</strong> has been waiting on an answer for more than ${WAITING_DAYS / 7} weeks:`, plain: `A job on ${house} has been waiting on an answer for more than ${WAITING_DAYS / 7} weeks:`, button: 'Open this job' },
  }[note.kind] || { heading: 'New note for you', subject: `New note for you on ${house}`, lead: `<strong>${esc(who)}</strong> mentioned you in a note on <strong>${esc(house)}</strong>:`, plain: `${who} mentioned you in a note on ${house}:`, button: 'Open this home' };
  const optOut = fromSub ? `You can switch these off in the hub: ${site}admin.html` : '';
  // photos a sub sent with their note
  const notePhotos = (Array.isArray(note.photos) ? note.photos : []).filter(u=>typeof u === 'string' && /^https:\/\//.test(u)).slice(0, 6);
  const font = 'font-family:Arial,Helvetica,sans-serif;';
  const html = `<table width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f5f4ef"><tr><td align="center" style="padding:24px 12px;">
  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;" bgcolor="#ffffff">
    <tr><td bgcolor="#4B4F54" style="padding:20px 24px;${font}font-size:20px;font-weight:bold;color:#ffffff;">Alden Homes Hub<br><span style="font-size:13px;font-weight:normal;color:#d9dccb;">${wording.heading}</span></td></tr>
    <tr><td style="padding:22px 24px 6px;${font}font-size:15px;line-height:1.5;color:#33363a;">${wording.lead}</td></tr>
    <tr><td style="padding:8px 24px 4px;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="#faf8f2" style="padding:14px 16px;border-left:4px solid #A3AA83;${font}font-size:15px;line-height:1.55;color:#33363a;">${esc(note.text || '').replace(/\n/g, '<br>')}</td></tr></table></td></tr>
    ${notePhotos.length ? `<tr><td style="padding:10px 24px 0;">${notePhotos.map(url=>`<a href="${esc(url)}"><img src="${esc(url)}" width="150" alt="Photo" style="width:150px;max-width:46%;height:auto;border:0;margin:0 6px 6px 0;"></a>`).join('')}</td></tr>` : ''}
    <tr><td style="padding:16px 24px 0;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#3f7a4e" style="padding:16px 12px;${font}font-size:17px;font-weight:bold;"><a href="${esc(link)}" style="color:#ffffff;text-decoration:none;">${wording.button} &rarr;</a></td></tr></table></td></tr>
    <tr><td style="padding:10px 24px 24px;${font}font-size:12px;line-height:1.5;color:#8a8f94;word-break:break-all;">Button not working? Copy this link: ${esc(link)}${optOut ? '<br><br>' + esc(optOut) : ''}</td></tr>
  </table></td></tr></table>`;
  const text = `${wording.plain}\n\n${note.text || ''}${notePhotos.length ? '\n\nPhotos:\n' + notePhotos.join('\n') : ''}\n\n${wording.button}: ${link}${optOut ? '\n\n' + optOut : ''}`;

  for(const uid of uids){
    try{
      const user = await admin.auth().getUser(uid);
      if(!user.email || user.disabled) continue;
      await transport.sendMail({ from, to: user.email, subject: wording.subject, text, html });
      logger.info('Emailed a note mention', { to: user.email, house });
    } catch(err){
      logger.error('Could not email a note mention', { uid, error: String(err) });
    }
  }
});

/* ============================================================
   onServiceRequestCreated — a new service request (homeowner's form, the Service Center, or the assistant)
   → ONE bell notice, kind 'serviceNew', for every login that switched on "A new service request comes in"
   (Admin Settings → My notifications; off by default; owner, 2026-12-02). onNoteCreated emails it and
   pushNoteCreated sends it to phones. Not tied to a home's notes (houseId ''), so it doesn't clutter the home's page.
   ============================================================ */
exports.onServiceRequestCreated = onDocumentCreated({ document: 'service-requests/{reqId}' }, async event=>{
  const r = event.data.data() || {};
  const wanted = await staffWanting('serviceNew');
  if(!wanted.length) return;
  let label = cleanText(r.address, 120) || cleanText(r.name, 80) || 'a home';
  if(typeof r.houseId === 'string' && r.houseId && r.houseId !== 'none'){
    const j = (await db.collection('jobs').doc(r.houseId).get()).data();
    if(j) label = [`${j.community || ''} ${j.lot || ''}`.trim(), cleanText(r.address, 120)].filter(Boolean).join(' · ');
  }
  const staff = r.addedBy && typeof r.addedBy === 'object' ? r.addedBy : null;
  const lines = [r.name && 'From: ' + cleanText(r.name, 80), r.phone && 'Phone: ' + cleanText(r.phone, 40), r.email && 'Email: ' + cleanText(r.email, 120),
    r.address && 'Address: ' + cleanText(r.address, 160)].filter(Boolean);
  const photos = (Array.isArray(r.photoUrls) ? r.photoUrls : []).filter(u=>typeof u === 'string' && /^https:\/\//.test(u)).slice(0, 6);
  await db.collection('notes').add({
    houseId: '', houseLabel: label, kind: 'serviceNew', requestId: event.params.reqId,
    text: lines.join('\n') + '\n\n' + (cleanText(r.description, 1500) || '(no description)'),
    by: staff ? { uid: String(staff.uid || ''), name: String(staff.name || 'Someone') } : { uid: '', name: cleanText(r.name, 80) || 'A homeowner' },
    mentions: wanted, ...(photos.length ? { photos } : {}), at: new Date().toISOString(), readBy: {},
  });
  logger.info('New service request notice', { request: event.params.reqId, people: wanted.length });
});

/* ============================================================
   onNoteReplied — someone commented on a note.
   The hub decides who should hear about it (everyone already in the conversation, plus
   anyone tagged in the comment) and saves that list on the comment as `notify`.
   This emails those people.
   ============================================================ */
if(EMAIL_ON) exports.onNoteReplied = onDocumentUpdated({ document: 'notes/{noteId}', secrets: [GMAIL_APP_PASSWORD] }, async event=>{
  const before = event.data.before.data() || {}, note = event.data.after.data() || {};
  const had = new Set((before.replies || []).map(r=>r.id));
  const fresh = (note.replies || []).filter(r=>r && r.id && !had.has(r.id));
  // only a newly added comment counts — not a check-off, a "read" flag or a deleted comment
  if(fresh.length !== 1 || (note.replies || []).length <= (before.replies || []).length) return;
  const reply = fresh[0];
  const author = (reply.by && reply.by.uid) || '';
  const uids = [...new Set(Array.isArray(reply.notify) ? reply.notify : [])].filter(uid=>uid && uid !== author);
  if(!uids.length) return;

  const nodemailer = require('nodemailer');
  const transport = nodemailer.createTransport({ service: 'gmail', auth: { user: MAIL_USER.value(), pass: GMAIL_APP_PASSWORD.value().replace(/\s+/g, '') } });
  const who = (reply.by && reply.by.name) || 'Someone';
  const house = note.houseId ? (note.houseLabel || 'a home') : 'the punch list';
  const site = 'https://aldenhomes.github.io/AldenHomesHUB/';
  const link = note.todo ? `${site}punch.html?item=${encodeURIComponent(event.params.noteId)}` : note.houseId ? `${site}house.html?id=${encodeURIComponent(note.houseId)}#notes` : `${site}punch.html`;
  const original = String(note.text || '');
  const font = 'font-family:Arial,Helvetica,sans-serif;';
  const html = `<table width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f5f4ef"><tr><td align="center" style="padding:24px 12px;">
  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;" bgcolor="#ffffff">
    <tr><td bgcolor="#4B4F54" style="padding:20px 24px;${font}font-size:20px;font-weight:bold;color:#ffffff;">Alden Homes Hub<br><span style="font-size:13px;font-weight:normal;color:#d9dccb;">New comment</span></td></tr>
    <tr><td style="padding:22px 24px 6px;${font}font-size:15px;line-height:1.5;color:#33363a;"><strong>${esc(who)}</strong> commented on a note on <strong>${esc(house)}</strong>:</td></tr>
    <tr><td style="padding:8px 24px 4px;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="#faf8f2" style="padding:14px 16px;border-left:4px solid #A3AA83;${font}font-size:15px;line-height:1.55;color:#33363a;">${esc(reply.text || '').replace(/\n/g, '<br>')}</td></tr></table></td></tr>
    <tr><td style="padding:10px 24px 0;${font}font-size:13px;line-height:1.5;color:#6b6f72;">The note: ${esc(original.slice(0, 300))}${original.length > 300 ? '…' : ''}</td></tr>
    <tr><td style="padding:16px 24px 0;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#3f7a4e" style="padding:16px 12px;${font}font-size:17px;font-weight:bold;"><a href="${esc(link)}" style="color:#ffffff;text-decoration:none;">Open the note &rarr;</a></td></tr></table></td></tr>
    <tr><td style="padding:10px 24px 24px;${font}font-size:12px;line-height:1.5;color:#8a8f94;word-break:break-all;">Button not working? Copy this link: ${esc(link)}</td></tr>
  </table></td></tr></table>`;
  const text = `${who} commented on a note on ${house}:\n\n${reply.text || ''}\n\nThe note: ${original.slice(0, 300)}\n\nOpen the note: ${link}`;
  for(const uid of uids){
    try{
      const user = await admin.auth().getUser(uid);
      if(!user.email || user.disabled) continue;
      await transport.sendMail({ from: `"Alden Homes Hub" <${MAIL_USER.value()}>`, to: user.email, subject: `New comment on ${house}`, text, html });
      logger.info('Emailed a note comment', { to: user.email, house });
    } catch(err){
      logger.error('Could not email a note comment', { uid, error: String(err) });
    }
  }
});

/* ============================================================
   onChangeOrderDecided — the buyer approved or declined a change order.
   • The staff member who wrote it is emailed either way.
   • On approval, each subcontractor with an item on it is emailed — this is the first
     they hear of it. If emails to subs are switched off (Admin Settings), they are not
     emailed; the office can send it later with "Notify subs" on the change order.
   ============================================================ */
if(EMAIL_ON) exports.onChangeOrderDecided = onDocumentWritten({ document: 'change-orders/{coId}', secrets: [GMAIL_APP_PASSWORD] }, async event=>{
  const before = event.data.before.exists ? event.data.before.data() : null;
  const after = event.data.after.exists ? event.data.after.data() : null;
  if(!after) return;
  // Sent to the buyer to sign → email them (owner, 2026-12-07). They sign on their own page.
  if(after.status === 'sent' && (!before || before.status !== 'sent')){
    const jobDoc = await db.collection('jobs').doc(after.houseId || '-').get();
    const job = jobDoc.exists ? { id: jobDoc.id, ...jobDoc.data() } : null;
    const to = job ? emailList(job.email) : [];
    if(!to.length){ await event.data.after.ref.update({ buyerNotice: 'no-email' }); return; }
    try{
      const link = await homeLinkFor(job.id), settings = await notifySettings(), transport = await mailTransport();
      const label = `Change order #${after.number || ''}${after.title ? ' — ' + after.title : ''}`;
      await transport.sendMail({
        from: `"Alden Homes" <${MAIL_USER.value()}>`, replyTo: settings.replyTo || MAIL_REPLY_TO.value() || undefined, to,
        subject: `Please review and sign: ${label}`,
        text: `${buyerGreeting(job)}\n\nA change order for your home is ready for you to review: ${label}.\n\nOpen your home's page to read it and approve and sign it (or decline it): ${link}\n\nAlden Homes`,
        html: mailShell('A change order to review', mailPara(`${esc(buyerGreeting(job))}<br><br>A change order for your home is ready for you to review: <strong>${esc(label)}</strong>.<br><br>Open your home's page to read it, then approve and sign it, or decline it.`) + mailButton(link, 'Review and sign')),
      });
      await event.data.after.ref.update({ buyerNotice: 'sent', buyerEmailedAt: new Date().toISOString(), buyerEmailedTo: to });
    } catch(err){
      logger.error('Could not email the buyer a change order', { error: String(err) });
      await event.data.after.ref.update({ buyerNotice: 'failed' });
    }
    return;
  }
  const justDecided = ['approved', 'declined'].includes(after.status) && (!before || before.status !== after.status);
  const askedToNotify = after.status === 'approved' && !!after.notifyRequestedAt && (!before || before.notifyRequestedAt !== after.notifyRequestedAt);
  if(!justDecided && !askedToNotify) return;

  const nodemailer = require('nodemailer');
  const transport = nodemailer.createTransport({ service: 'gmail', auth: { user: MAIL_USER.value(), pass: GMAIL_APP_PASSWORD.value().replace(/\s+/g, '') } });
  const font = 'font-family:Arial,Helvetica,sans-serif;';
  const house = after.houseLabel || 'a home';
  const label = `Change order #${after.number || ''}${after.title ? ' — ' + after.title : ''}`;
  const shell = (heading, inner)=>`<table width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f5f4ef"><tr><td align="center" style="padding:24px 12px;">
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;" bgcolor="#ffffff">
      <tr><td bgcolor="#4B4F54" style="padding:20px 24px;${font}font-size:20px;font-weight:bold;color:#ffffff;">Alden Homes<br><span style="font-size:13px;font-weight:normal;color:#d9dccb;">${esc(heading)}</span></td></tr>
      ${inner}
    </table></td></tr></table>`;
  const button = (href, text)=>`<tr><td style="padding:16px 24px 0;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#3f7a4e" style="padding:16px 12px;${font}font-size:17px;font-weight:bold;"><a href="${esc(href)}" style="color:#ffffff;text-decoration:none;">${esc(text)} &rarr;</a></td></tr></table></td></tr>
      <tr><td style="padding:10px 24px 24px;${font}font-size:12px;line-height:1.5;color:#8a8f94;word-break:break-all;">Button not working? Copy this link: ${esc(href)}</td></tr>`;

  // 1. tell the staff member who wrote it
  if(justDecided && after.createdBy && after.createdBy.email){
    const who = (after.decision && after.decision.by) || 'The home buyer';
    const verb = after.status === 'approved' ? 'approved and signed' : 'declined';
    const link = `https://aldenhomes.github.io/AldenHomesHUB/house.html?id=${encodeURIComponent(after.houseId || '')}#changeorders`;
    try{
      await transport.sendMail({
        from: `"Alden Homes Hub" <${MAIL_USER.value()}>`, to: after.createdBy.email,
        subject: `${after.status === 'approved' ? 'Approved' : 'Declined'}: ${label} on ${house}`,
        text: `${who} ${verb} ${label} on ${house}.\n\nOpen this home: ${link}`,
        html: shell(after.status === 'approved' ? 'Change order approved' : 'Change order declined',
          `<tr><td style="padding:22px 24px 4px;${font}font-size:15px;line-height:1.5;color:#33363a;"><strong>${esc(who)}</strong> ${verb} <strong>${esc(label)}</strong> on ${esc(house)}.</td></tr>${button(link, 'Open this home')}`),
      });
    } catch(err){ logger.error('Could not email the change order result to staff', { error: String(err) }); }
  }

  // 2. on approval, tell the subs who have work on it
  if(after.status !== 'approved' || after.subNotifiedAt) return;
  const settings = await notifySettings();
  if(settings.paused && !askedToNotify){
    await event.data.after.ref.update({ subNotice: 'paused' });
    logger.info('Change order approved; subs not emailed because emails are switched off', { house });
    return;
  }
  const bySub = {};
  (after.items || []).forEach(i=>{ if(i.subId) (bySub[i.subId] = bySub[i.subId] || []).push(i.desc || ''); });
  const emailed = [], skipped = [];
  for(const subId of Object.keys(bySub)){
    const doc = await db.collection('subs').doc(subId).get();
    if(!doc.exists) continue;
    const sub = doc.data();
    const recipients = String(sub.email || '').split(/[;,]/).map(s=>s.trim()).filter(Boolean);
    if(!recipients.length){ skipped.push(sub.name || subId); continue; }
    let token = sub.linkToken;
    if(!token){ token = newToken(); await doc.ref.update({ linkToken: token }); }
    const link = `${PORTAL_URL}?k=${encodeURIComponent(token)}`;
    const items = bySub[subId];
    try{
      await transport.sendMail({
        from: `"${MAIL_NAME.value()}" <${MAIL_USER.value()}>`, replyTo: settings.replyTo || MAIL_REPLY_TO.value() || undefined, to: recipients,
        subject: `Approved change order — ${house}`,
        text: `Hi ${sub.name || ''},\n\nThe home buyer has approved a change order at ${house}${after.address ? ' (' + after.address + ')' : ''} that includes work for you:\n\n${items.map(d=>'- ' + d).join('\n')}\n\nSee it with the rest of your Alden Homes jobs: ${link}\n\nThank you,\nAlden Homes`,
        html: shell('Approved change order',
          `<tr><td style="padding:22px 24px 4px;${font}font-size:15px;line-height:1.5;color:#33363a;">Hi ${esc(sub.name || '')},<br><br>The home buyer has approved a change order at <strong>${esc(house)}</strong>${after.address ? ' (' + esc(after.address) + ')' : ''} that includes work for you:</td></tr>
           <tr><td style="padding:8px 24px 4px;"><table width="100%" cellpadding="0" cellspacing="0" border="0">${items.map(d=>`<tr><td style="padding:11px 0;border-top:1px solid #e2ddd0;${font}font-size:15px;font-weight:bold;color:#4B4F54;">${esc(d)}</td></tr>`).join('')}</table></td></tr>
           ${button(link, 'Open my jobs')}`),
      });
      emailed.push(sub.name || subId);
    } catch(err){
      skipped.push(sub.name || subId);
      logger.error('Could not email a sub about a change order', { sub: sub.name, error: String(err) });
    }
  }
  await event.data.after.ref.update({ subNotifiedAt: new Date().toISOString(), subNotice: 'sent', subsEmailed: emailed, subsSkipped: skipped });
  logger.info('Change order approved; subs notified', { house, emailed: emailed.length, skipped: skipped.length });
});

/* ============================================================
   onChangeOrderToSchedule — an approved change order goes into the notes of each vendor's jobs on the home's
   build schedule (owner, 2026-12-07), so the selections Chase sent them stay up to date. Descriptions only, no prices.
   Goes into the vendor's jobs that aren't done yet (or their last job if all are done). Runs whether or not emails are on.
   ============================================================ */
exports.onChangeOrderToSchedule = onDocumentWritten({ document: 'change-orders/{coId}' }, async event=>{
  const before = event.data.before.exists ? event.data.before.data() : null;
  const after = event.data.after.exists ? event.data.after.data() : null;
  if(!after || after.status !== 'approved' || (before && before.status === 'approved') || after.scheduleNotedAt) return;
  const bySub = {};
  (after.items || []).forEach(i=>{ if(i.subId && i.desc) (bySub[i.subId] = bySub[i.subId] || []).push(String(i.desc).slice(0, 300)); });
  if(!Object.keys(bySub).length) return;
  const ref = db.collection('build-schedules').doc(after.houseId || '-');
  const head = `— Change order #${after.number || ''} approved ${niceDate(todayIso())} —`, tail = `— end of change order #${after.number || ''} —`;
  const noted = await db.runTransaction(async tx=>{
    const doc = await tx.get(ref);
    if(!doc.exists) return 0;
    const tasks = (doc.data().tasks || []).map(t=>({ ...t }));
    let n = 0;
    Object.entries(bySub).forEach(([subId, items])=>{
      const mine = tasks.filter(t=>(t.subIds || []).includes(subId));
      const open = mine.filter(t=>!t.done);
      (open.length ? open : mine.slice(-1)).forEach(t=>{
        if(String(t.notes || '').includes(`Change order #${after.number || ''} approved`)) return;
        const block = [head, ...items.map(d=>'• ' + d), tail].join('\n');
        t.notes = t.notes ? t.notes + '\n\n' + block : block;
        n++;
      });
    });
    if(n) tx.update(ref, { tasks, updatedAt: new Date().toISOString() });
    return n;
  });
  await event.data.after.ref.update({ scheduleNotedAt: new Date().toISOString(), scheduleNoted: noted });
  logger.info('Change order put on the build schedule', { house: after.houseLabel, jobs: noted });
});

/* ============================================================
   onScheduleSend — the office pressed "Send to subs" on a house
   ============================================================ */
if(EMAIL_ON) exports.onScheduleSend = onDocumentWritten({ document: 'build-schedules/{houseId}', secrets: [GMAIL_APP_PASSWORD] }, async event=>{
  const before = event.data.before.exists ? event.data.before.data() : null;
  const after = event.data.after.exists ? event.data.after.data() : null;
  // Only act when the "send" button was just pressed — not on every edit to the schedule.
  if(!after) return;
  const sendPressed = !!after.sendRequestedAt && !(before && before.sendRequestedAt === after.sendRequestedAt);
  if(!sendPressed){
    // ...or when a vendor was just swapped in for one who declined (construction.html sets askNow)
    const askNow = after.askNow && after.askNow.at && !(before && before.askNow && before.askNow.at === after.askNow.at) ? after.askNow : null;
    if(askNow && after.sentAt) await askSwappedIn(event.params.houseId, after, askNow);
    // ...or new plans / notes the vendors should hear about (house.html plans upload, selections signed)
    const notice = after.vendorNotice && after.vendorNotice.at && !(before && before.vendorNotice && before.vendorNotice.at === after.vendorNotice.at) ? after.vendorNotice : null;
    if(notice && after.sentAt) await sendVendorNotice(event.params.houseId, after, notice, event.data.after.ref);
    return;
  }

  const houseId = event.params.houseId;
  const settings = await notifySettings();
  if(settings.paused){
    // Emails are switched off on the Admin Settings page. The house is still shared with subs
    // (they can see it from their link), but nobody is emailed — and nothing is marked as
    // "asked", so they'll be picked up by the morning follow-up once emails are back on.
    const now = new Date().toISOString();
    await event.data.after.ref.update({ sentAt: now, lastSend: { at: now, emailed: [], skipped: [], failed: [], paused: true } });
    logger.info('Schedule shared with subs, emails are switched off', { house: houseName(after) });
    return;
  }
  const today = todayIso();
  const bySub = {};
  (after.tasks || []).forEach(t=>{
    // everything still ahead that the sub hasn't answered yet
    if(!t.id || !t.start || t.done || t.end < today) return;
    (t.subIds || []).forEach(subId=>{
      if(((t.confirm && t.confirm[subId]) || 'pending') !== 'pending') return;
      (bySub[subId] = bySub[subId] || []).push({ houseId, sched: after, t, was: movedFrom(t, subId) });
    });
  });

  const outcome = await emailSubs(bySub, 'new', settings);
  const now = new Date().toISOString();
  await recordAsked(outcome.asked, { [houseId]: {
    sentAt: now,
    lastSend: { at: now, emailed: outcome.emailed, skipped: outcome.skipped, failed: outcome.failed },
  } });
  logger.info('Schedule sent to subs', { house: houseName(after), emailed: outcome.emailed.length, skipped: outcome.skipped.length, failed: outcome.failed.length });
});

/* ---- vendor notices (owner, 2026-12-21) ----
   build-schedules/{id}.vendorNotice = { at, kind: 'plans' | 'notes', subIds?: [], count?, by? } on a SENT house emails the vendors:
   'plans' = new plans were added (every vendor with a job not yet done, or the subIds given); 'notes' = notes were added to their jobs
   (only subIds, each sees their own jobs' notes). Respects the Admin Settings pause. Result kept as lastNotice. */
function buildNoticeEmail(sub, sched, kind, jobs, link, count){
  const where = houseName(sched), addr = sched.address || '';
  const subject = kind === 'plans' ? `New plans for ${where}` : `Notes added to your ${jobs.length === 1 ? 'job' : 'jobs'} at ${where}`;
  const intro = kind === 'plans'
    ? `${count > 1 ? count + ' new plan files were' : 'New plans were'} added for ${where}${addr ? ' (' + addr + ')' : ''}. You can see them on your link.`
    : `Notes were added to your ${jobs.length === 1 ? 'job' : 'jobs'} at ${where}${addr ? ' (' + addr + ')' : ''}. They're below and on your link.`;
  const blocks = kind === 'notes' ? jobs.map(t=>({ title: t.title || 'Job', when: t.start ? (t.start === t.end ? niceDate(t.start) : `${niceDate(t.start)} – ${niceDate(t.end)}`) : '', notes: String(t.notes || '').trim() })) : [];
  const text = [`Hi ${sub.name || ''},`, '', intro, '',
    ...blocks.map(b=>`${b.title}${b.when ? ' — ' + b.when : ''}\n${b.notes}\n`),
    `Open your link (no login needed): ${link}`, '', 'Thank you,', 'Alden Homes'].join('\n');
  const font = 'font-family:Arial,Helvetica,sans-serif;';
  const html = `<table width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f5f4ef"><tr><td align="center" style="padding:24px 12px;">
  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;" bgcolor="#ffffff">
    <tr><td bgcolor="#4B4F54" style="padding:20px 24px;${font}font-size:20px;font-weight:bold;color:#ffffff;">Alden Homes<br><span style="font-size:13px;font-weight:normal;color:#d9dccb;">${kind === 'plans' ? 'New plans' : 'Job notes'} — ${esc(where)}</span></td></tr>
    <tr><td style="padding:22px 24px 4px;${font}font-size:15px;line-height:1.5;color:#33363a;">Hi ${esc(sub.name || '')},<br><br>${esc(intro)}</td></tr>
    ${blocks.length ? `<tr><td style="padding:10px 24px 4px;"><table width="100%" cellpadding="0" cellspacing="0" border="0">
      ${blocks.map(b=>`<tr><td style="padding:13px 0;border-top:1px solid #e2ddd0;${font}color:#33363a;">
        <div style="font-size:16px;font-weight:bold;color:#4B4F54;">${esc(b.title)}</div>
        ${b.when ? `<div style="font-size:14px;padding-top:3px;">${esc(b.when)}</div>` : ''}
        <div style="font-size:14px;line-height:1.5;padding-top:6px;">${esc(b.notes).replace(/\n/g, '<br>')}</div></td></tr>`).join('')}
    </table></td></tr>` : ''}
    <tr><td style="padding:14px 24px 0;">
      <table width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#3f7a4e" style="padding:17px 12px;${font}font-size:18px;font-weight:bold;"><a href="${esc(link)}" style="color:#ffffff;text-decoration:none;">${kind === 'plans' ? 'See the plans' : 'Open my jobs'} &rarr;</a></td></tr></table>
    </td></tr>
    <tr><td style="padding:10px 24px 0;${font}font-size:12px;line-height:1.5;color:#8a8f94;word-break:break-all;">Button not working? Copy this link: ${esc(link)}</td></tr>
    <tr><td style="padding:20px 24px 24px;${font}font-size:15px;color:#33363a;">Thank you,<br>Alden Homes</td></tr>
  </table></td></tr></table>`;
  return { subject, text, html };
}
async function sendVendorNotice(houseId, sched, notice, ref){
  const settings = await notifySettings();
  const now = new Date().toISOString();
  if(settings.paused){ await ref.update({ lastNotice: { at: now, kind: notice.kind, paused: true, emailed: [], skipped: [], failed: [] } }); return; }
  const kind = notice.kind === 'notes' ? 'notes' : 'plans';
  const only = Array.isArray(notice.subIds) ? notice.subIds.filter(x=>typeof x === 'string' && x).slice(0, 40) : null;
  const today = todayIso();
  const bySub = {};
  (sched.tasks || []).forEach(t=>{
    if(!t.id || t.done) return;
    if(kind === 'plans' && t.end && t.end < today) return;
    (t.subIds || []).forEach(subId=>{
      if(only && !only.includes(subId)) return;
      if(kind === 'notes' && !String(t.notes || '').trim()) return;
      (bySub[subId] = bySub[subId] || []).push(t);
    });
  });
  const outcome = { emailed: [], skipped: [], failed: [] };
  const ids = Object.keys(bySub);
  if(ids.length){
    const nodemailer = require('nodemailer');
    const transport = nodemailer.createTransport({ service: 'gmail', auth: { user: MAIL_USER.value(), pass: GMAIL_APP_PASSWORD.value().replace(/\s+/g, '') } });
    const from = `"${MAIL_NAME.value()}" <${MAIL_USER.value()}>`;
    const replyTo = settings.replyTo || MAIL_REPLY_TO.value() || undefined;
    for(const subId of ids){
      const doc = await db.collection('subs').doc(subId).get();
      if(!doc.exists) continue;
      const sub = { id: subId, ...doc.data() };
      const to = String(sub.email || '').split(/[;,]/).map(s=>s.trim()).filter(Boolean);
      if(!to.length){ outcome.skipped.push(sub.name || subId); continue; }
      if(!sub.linkToken){ sub.linkToken = newToken(); await doc.ref.update({ linkToken: sub.linkToken }); }
      const jobs = bySub[subId].sort((a, b)=>String(a.start || '').localeCompare(String(b.start || '')));
      const mail = buildNoticeEmail(sub, sched, kind, jobs, `${PORTAL_URL}?k=${encodeURIComponent(sub.linkToken)}`, Number(notice.count) || 0);
      try{ await transport.sendMail({ from, replyTo, to, subject: mail.subject, text: mail.text, html: mail.html }); outcome.emailed.push(sub.name || subId); }
      catch(err){ outcome.failed.push(sub.name || subId); logger.error('Could not email a vendor notice', { sub: sub.name, error: String(err) }); }
    }
  }
  await ref.update({ lastNotice: { at: now, kind, ...outcome } });
  logger.info('Vendor notice', { house: houseName(sched), kind, ...outcome });
}

/* ---- signed selections → the home's schedule (owner, 2026-12-21: a schedule is often sent as a placeholder before selections;
   when the sheet is signed the picks must reach the right vendors and they must be told). When jobs/{id}.selPicks.at changes and the
   home has a build schedule, each job's notes get its picks (same block and SEL_FOR_TASK as construction.html — KEEP BOTH COPIES THE
   SAME), picksAt is set, and on a SENT house the vendors whose notes changed get a 'notes' vendorNotice. */
const SEL_FOR_TASK = {
  'plumbing-ri': ['cc:50', 'q:b256', 'q:b300', 'q:b340', 'q:b258'], 'plumbing-finish-out': ['cc:50'], 'beams-and-plumbing-ri': ['cc:50'],
  'hvac-ri': ['cc:52'], 'hvac-finish-out': ['cc:52'],
  'electrical-ri': ['cc:54'], 'electrical-finish-out': ['cc:54'], 'electrical-plans': ['cc:54'], 'light-delivery': ['cc:54'], 'electric-slab-rough-in': ['cc:54'],
  'energy-star': ['cc:55', 'cc:38'], 'energy-star-inspection': ['cc:55', 'cc:38'], 'wall-insulation': ['cc:38'], 'ceiling-insulation': ['cc:38'],
  'measure-kitchen': ['cc:70'], 'kitchen-delivery': ['cc:70'], 'kitchen-install': ['cc:70'],
  'countertop-template': ['q:b500', 'q:b193'], 'counter-tops-installed': ['q:b500', 'q:b193'],
  'backsplash': ['q:b523', 'q:b524'],
  'hard-floors': ['q:b790'], 'carpet': ['q:b790', 'q:b720', 'q:bsmt720'],
  'appliances': ['cc:74'],
  'siding-install': ['cc:40', 'cc:42', 'cc:78'], 'exterior-masonry': ['q:b170', 'q:caststone', 'q:b173'],
  'shingle-delivery': ['q:roof', 'q:standseam', 'cc:36'],
  'window-and-door-delivery': ['sec:win', 'q:fdstyle', 'q:fdglass', 'q:b231', 'q:b232', 'q:b234', 'q:b236', 'q:b238', 'q:b616', 'q:b152', 'q:b164', 'q:b134'],
  'garage-door-install': ['q:gdstyle', 'q:gdcolor', 'q:gdglass', 'q:b160', 'q:b161'],
  'trim-delivery': ['cc:58', 'cc:57'], 'trim-install': ['cc:58', 'cc:57'], 'trim-and-railing-finish-out': ['cc:58', 'cc:57', 'cc:41'], 'trim-finish-out': ['cc:58', 'cc:57'],
  'closet-shelves': ['cc:59'], 'painting': ['cc:60'], 'drywall': ['q:b221'],
  'fireplace-install': ['cc:71'], 'fireplace-mantle-and-surround-install': ['cc:71', 'q:b552', 'q:b560', 'q:b562'],
  'frame': ['cc:34', 'q:b760', 'q:b740', 'q:b768'], 'sub-floor-framing': ['cc:34'], 'trusses': ['cc:34'], 'lumber-delivery': ['cc:34'], 'deck-lumber-delivery': ['cc:30', 'cc:41'],
  'basement-excavation': ['cc:14'], 'set-walls': ['cc:14'], 'pour-basement-floor': ['cc:14', 'cc:16'], 'pour-garage-slab': ['cc:16', 'q:ze_house', 'q:ze_door', 'q:ze_walk', 'q:ze_deck'],
  'garage-and-porch-block': ['q:ze_house', 'q:ze_door', 'q:ze_walk', 'q:ze_deck'],
  'excavation': ['cc:14'], 'foundation-block': ['cc:14'], 'pour-slab': ['cc:16', 'q:ze_house', 'q:ze_door', 'q:ze_walk', 'q:ze_deck'],
  'slab-r-i': ['cc:50'], 'floor-outlet-and-conduit-install': ['cc:54'], 'electrical-walk-through': ['cc:54'],
};
const PICKS_START = '— Selections from the signed sheet —', PICKS_END = '— end of selections —';
function picksForTask(t, picks){
  const keys = SEL_FOR_TASK[t.taskId] || [];
  const hit = p=>keys.some(k=>{ const [kind, v] = k.split(':'); return kind === 'cc' ? Number(v) === p.cc : kind === 'sec' ? p.s === v : (p.q === v || (String(p.q).startsWith(v) && /^[a-z]$/.test(String(p.q).slice(v.length)))); });
  return picks.filter(hit);
}
function notesWithPicks(notes, picks){
  const esc2 = x=>x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const base = String(notes || '').replace(new RegExp('\\n*' + esc2(PICKS_START) + '[\\s\\S]*?' + esc2(PICKS_END) + '\\n*', 'g'), '\n').trim();
  if(!picks.length) return base;
  const block = [PICKS_START, ...picks.map(p=>'• ' + (p.sn ? p.sn + ' — ' : '') + p.t + ': ' + p.c), PICKS_END].join('\n');
  return base ? base + '\n\n' + block : block;
}
exports.onSelPicks = onDocumentWritten({ document: 'jobs/{houseId}' }, async event=>{
  const before = event.data.before.exists ? event.data.before.data() : null;
  const after = event.data.after.exists ? event.data.after.data() : null;
  const at = after && after.selPicks && after.selPicks.at;
  if(!at || (before && before.selPicks && before.selPicks.at === at)) return;
  const ref = db.collection('build-schedules').doc(event.params.houseId);
  const snap = await ref.get();
  if(!snap.exists) return;           // no schedule yet: picks go in when Chase starts it
  const sched = snap.data();
  if(sched.picksAt && sched.picksAt >= at) return;
  const picks = Array.isArray(after.selPicks.picks) ? after.selPicks.picks : [];
  const changedSubs = new Set();
  const tasks = (sched.tasks || []).map(t=>{
    const next = notesWithPicks(t.notes, picksForTask(t, picks));
    if(next === String(t.notes || '').trim() || next === (t.notes || '')) return t;
    if(!t.done) (t.subIds || []).forEach(id=>changedSubs.add(id));
    return { ...t, notes: next };
  });
  const now = new Date().toISOString();
  const update = { tasks, picksAt: at };
  if(sched.sentAt && changedSubs.size) update.vendorNotice = { at: now, kind: 'notes', subIds: [...changedSubs], by: 'Selections signed' };
  await ref.update(update);
  logger.info('Selections put into the schedule', { house: houseName(sched), vendors: changedSubs.size, sent: !!sched.sentAt });
});

// A vendor picked to replace one who declined, on a house the subs already have: email just that
// vendor their unanswered jobs on this house now, rather than leaving it for the 7:00 follow-up.
// With emails switched off nothing is sent or marked, so the follow-up picks it up once they're on.
async function askSwappedIn(houseId, sched, askNow){
  const settings = await notifySettings();
  if(settings.paused) return;
  const ids = (Array.isArray(askNow.subIds) ? askNow.subIds : []).filter(x=>typeof x === 'string' && x).slice(0, 10);
  // "Email this job to them again" (construction.html): just those jobs, even if already asked or answered
  const force = askNow.force === true;
  const onlyTasks = Array.isArray(askNow.taskIds) ? askNow.taskIds.filter(x=>typeof x === 'string' && x).slice(0, 20) : null;
  const today = todayIso();
  const bySub = {};
  (sched.tasks || []).forEach(t=>{
    if(!t.id || !t.start || t.done || (!force && t.end < today)) return;
    if(onlyTasks && !onlyTasks.includes(t.id)) return;
    (t.subIds || []).forEach(subId=>{
      if(!ids.includes(subId)) return;
      if(!force && ((t.confirm && t.confirm[subId]) || 'pending') !== 'pending') return;
      const asked = t.asked && t.asked[subId];
      if(!force && asked && asked.start === t.start && asked.end === t.end) return; // already asked about these dates
      (bySub[subId] = bySub[subId] || []).push({ houseId, sched, t, was: movedFrom(t, subId) });
    });
  });
  const outcome = await emailSubs(bySub, 'new', settings);
  await recordAsked(outcome.asked);
  logger.info('Swapped-in vendor asked', { house: houseName(sched), emailed: outcome.emailed, skipped: outcome.skipped, failed: outcome.failed });
}

/* ============================================================
   dailyFollowUp — changes, new assignments and reminders
   ============================================================ */
// Keep track of how long each sub has had each job without answering. Returns the ones
// that have just passed WAITING_DAYS, and whether anything on the tasks was changed.
// The clock restarts if the job's dates move, and stops once they answer or the job is done.
function trackWaiting(tasks, today){
  const overdue = [];
  let changed = false;
  tasks.forEach(t=>{
    if(!t.id || !t.start) return;
    const open = !t.done && t.end >= today;
    const isWaiting = subId=>open && (t.subIds || []).includes(subId) && ((t.confirm && t.confirm[subId]) || 'pending') === 'pending';
    const waiting = { ...(t.waiting || {}) };
    let touched = false;
    Object.keys(waiting).forEach(subId=>{ if(!isWaiting(subId)){ delete waiting[subId]; touched = true; } });
    (t.subIds || []).filter(isWaiting).forEach(subId=>{
      const w = waiting[subId];
      if(!w || w.start !== t.start || w.end !== t.end){
        waiting[subId] = { start: t.start, end: t.end, since: today };
        touched = true;
      } else if(!w.notified && daysBetween(w.since, today) >= WAITING_DAYS){
        waiting[subId] = { ...w, notified: today };
        overdue.push({ t, subId, since: w.since });
        touched = true;
      }
    });
    if(touched){ t.waiting = waiting; changed = true; }
  });
  return { overdue, changed };
}
// Runs every morning whether or not emails to subs are switched on — this one is for the office.
async function flagLongWaits(snap, today){
  for(const doc of snap.docs){
    if(!doc.data().sentAt) continue;
    if(!trackWaiting(JSON.parse(JSON.stringify(doc.data().tasks || [])), today).changed) continue;
    try{
      const found = await db.runTransaction(async tx=>{
        const fresh = await tx.get(doc.ref);
        if(!fresh.exists || !fresh.data().sentAt) return null;
        const tasks = fresh.data().tasks || [];
        const result = trackWaiting(tasks, today);
        if(result.changed) tx.update(doc.ref, { tasks });
        return { sched: fresh.data(), overdue: result.overdue };
      });
      for(const o of (found ? found.overdue : [])){
        const subDoc = await db.collection('subs').doc(o.subId).get();
        const name = (subDoc.exists && subDoc.data().name) || 'A subcontractor';
        await notifyStaff('subWaiting', {
          houseId: doc.id, sched: found.sched, taskId: o.t.id,
          by: { type: 'system', name: 'Hub reminder' },
          text: `${name} still hasn't answered on ${o.t.title || 'a job'} — ${whenText(o.t)}. Waiting since ${niceDate(o.since)}.`,
        });
      }
    } catch(err){ logger.error('Could not check a house for long waits', { house: doc.id, error: String(err) }); }
  }
}

/* Reminders people set on a note (the little bell on a home's Notes): `reminders: { uid: 'YYYY-MM-DD' }`,
   with `remindNext` = the earliest one still waiting. On the morning it's due, the note goes back
   on that person's bell marked as a reminder, they're emailed, and the reminder is cleared. */
async function sendNoteReminders(today){
  const snap = await db.collection('notes').where('remindNext', '>', '').where('remindNext', '<=', today).get();
  if(snap.empty) return;
  const nodemailer = require('nodemailer');
  const transport = nodemailer.createTransport({ service: 'gmail', auth: { user: MAIL_USER.value(), pass: GMAIL_APP_PASSWORD.value().replace(/\s+/g, '') } });
  const site = 'https://aldenhomes.github.io/AldenHomesHUB/';
  const font = 'font-family:Arial,Helvetica,sans-serif;';
  let sent = 0;
  for(const doc of snap.docs){
    const note = doc.data();
    const reminders = note.reminders || {};
    const due = Object.keys(reminders).filter(uid=>reminders[uid] && reminders[uid] <= today);
    const left = Object.keys(reminders).filter(uid=>!due.includes(uid) && reminders[uid]).map(uid=>reminders[uid]).sort();
    const now = new Date().toISOString();
    // back on their bell as unread, and the reminder itself is used up
    const patch = { remindNext: left[0] || '', lastAt: now };
    due.forEach(uid=>{
      patch['reminders.' + uid] = admin.firestore.FieldValue.delete();
      patch['reminded.' + uid] = today;
      patch['readBy.' + uid] = false;
    });
    if(due.length) patch.watchers = admin.firestore.FieldValue.arrayUnion(...due);
    try{ await doc.ref.update(patch); }
    catch(err){ logger.error('Could not update a note after its reminder', { note: doc.id, error: String(err) }); continue; }

    const house = note.houseId ? (note.houseLabel || 'a home') : 'the punch list';
    const link = note.houseId ? `${site}house.html?id=${encodeURIComponent(note.houseId)}#notes` : `${site}punch.html`;
    const who = (note.by && note.by.name) || 'Someone';
    const html = `<table width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f5f4ef"><tr><td align="center" style="padding:24px 12px;">
  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;" bgcolor="#ffffff">
    <tr><td bgcolor="#4B4F54" style="padding:20px 24px;${font}font-size:20px;font-weight:bold;color:#ffffff;">Alden Homes Hub<br><span style="font-size:13px;font-weight:normal;color:#d9dccb;">Your reminder</span></td></tr>
    <tr><td style="padding:22px 24px 6px;${font}font-size:15px;line-height:1.5;color:#33363a;">You asked to be reminded today about this note from <strong>${esc(who)}</strong> on <strong>${esc(house)}</strong>:</td></tr>
    <tr><td style="padding:8px 24px 4px;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="#faf8f2" style="padding:14px 16px;border-left:4px solid #c98a2b;${font}font-size:15px;line-height:1.55;color:#33363a;">${esc(note.text || '').replace(/\n/g, '<br>')}</td></tr></table></td></tr>
    <tr><td style="padding:16px 24px 0;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#3f7a4e" style="padding:16px 12px;${font}font-size:17px;font-weight:bold;"><a href="${esc(link)}" style="color:#ffffff;text-decoration:none;">Open the note &rarr;</a></td></tr></table></td></tr>
    <tr><td style="padding:10px 24px 24px;${font}font-size:12px;line-height:1.5;color:#8a8f94;word-break:break-all;">Button not working? Copy this link: ${esc(link)}</td></tr>
  </table></td></tr></table>`;
    const text = `You asked to be reminded today about this note from ${who} on ${house}:\n\n${note.text || ''}\n\nOpen the note: ${link}`;
    for(const uid of due){
      try{
        const user = await admin.auth().getUser(uid);
        if(!user.email || user.disabled) continue;
        await transport.sendMail({ from: `"Alden Homes Hub" <${MAIL_USER.value()}>`, to: user.email, subject: `Reminder: note on ${house}`, text, html });
        sent++;
      } catch(err){ logger.error('Could not email a note reminder', { uid, error: String(err) }); }
    }
  }
  logger.info('Note reminders sent', { sent });
}

if(EMAIL_ON) exports.dailyFollowUp = onSchedule({ schedule: 'every day 07:00', timeZone: TIME_ZONE, secrets: [GMAIL_APP_PASSWORD] }, async ()=>{
  // reminders people set for themselves go out whatever else happens below
  try{ await sendNoteReminders(todayIso()); } catch(err){ logger.error('Note reminders failed', { error: String(err) }); }
  await flagLongWaits(await db.collection('build-schedules').get(), todayIso());
  const settings = await notifySettings();
  if(settings.paused){ logger.info('Emails are switched off on the Admin Settings page — nothing sent.'); return; }
  const { remindAfterDays } = settings;
  const today = todayIso();

  const changed = {};   // never asked about these dates (new on the house, or the dates moved)
  const reminders = {}; // asked, and still no answer three weeks (remindAfterDays) later
  const snap = await db.collection('build-schedules').get();
  snap.forEach(doc=>{
    const sched = doc.data();
    if(!sched.sentAt) return; // drafts never email anyone
    (sched.tasks || []).forEach(t=>{
      if(!t.id || !t.start || t.done || t.end < today) return;
      (t.subIds || []).forEach(subId=>{
        if(((t.confirm && t.confirm[subId]) || 'pending') !== 'pending') return;
        const asked = t.asked && t.asked[subId];
        const item = { houseId: doc.id, sched, t, was: movedFrom(t, subId) };
        if(!asked || asked.start !== t.start || asked.end !== t.end){
          (changed[subId] = changed[subId] || []).push(item);
        } else if(daysBetween((asked.at || '').slice(0, 10) || today, today) >= remindAfterDays){
          (reminders[subId] = reminders[subId] || []).push(item);
        }
      });
    });
  });

  const a = await emailSubs(changed, 'changed', settings);
  const b = await emailSubs(reminders, 'reminder', settings);
  await recordAsked([...a.asked, ...b.asked]);
  logger.info('Daily follow-up finished', { changes: a.emailed.length, reminders: b.emailed.length, skipped: [...a.skipped, ...b.skipped], failed: [...a.failed, ...b.failed] });
});

/* ============================================================
   PUSH NOTIFICATIONS (owner, 2026-11-02: "I like push notifications… what about Android… in the hub settings a clear easy
   way to choose what notifications you get").
   Anything that lands on someone's bell can also buzz their phone (iPhone: hub added to the Home Screen; Android / computers:
   Chrome, Edge, Firefox). Standard web push (VAPID keys): the public key is below and in admin.html, the private key is the
   secret VAPID_PRIVATE_KEY. Phones that switched it on are kept in `push-subs/{hash of the phone's address}` = { uid, sub, ua, at }
   — written only here, so no security rule. Each person's choices: settings/staff-notify[uid].push = { kind: false } (missing = on).
   Separate from the email functions on purpose: nothing about the emails changes.
   ============================================================ */
const VAPID_PUBLIC = 'BNqgxCeJTsbjjZ75dczr2xKhqarfcxVDAvrq3zrxaTskgAc4JsEOWJHUjqdUACuI2JikZz1SKa5dDvfpHEluFmc';
const PUSH_ON = process.env.ENABLE_PUSH === '1';
const VAPID_PRIVATE_KEY = PUSH_ON ? defineSecret('VAPID_PRIVATE_KEY') : null;
const PUSH_SITE = 'https://aldenhomes.github.io/AldenHomesHUB/';
// the kinds a person can switch on/off for their phone (the invoice notices share one switch)
const pushKey = kind=>['invReview', 'invReady'].includes(kind) ? 'invoices' : kind;
const noteKindOf = note=>note.kind || (note.todo ? 'punch' : 'mention');

async function pushTo(uids, kind, msg){
  uids = [...new Set((uids || []).filter(Boolean))];
  if(!uids.length) return 0;
  const prefs = (await db.collection('settings').doc('staff-notify').get()).data() || {};
  const want = uids.filter(u=>(((prefs[u] || {}).push) || {})[pushKey(kind)] !== false);
  if(!want.length) return 0;
  const webpush = require('web-push');
  webpush.setVapidDetails('mailto:aldenhomesserver@gmail.com', VAPID_PUBLIC, VAPID_PRIVATE_KEY.value());
  const payload = JSON.stringify({ title: String(msg.title || 'Alden Homes Hub').slice(0, 120), body: String(msg.body || '').slice(0, 300),
    url: PUSH_SITE + (msg.url || 'index.html'), tag: msg.tag || '' });
  let sent = 0;
  for(let i = 0; i < want.length; i += 10){
    const snap = await db.collection('push-subs').where('uid', 'in', want.slice(i, i + 10)).get();
    await Promise.all(snap.docs.map(async d=>{
      try{ await webpush.sendNotification(d.data().sub, payload, { TTL: 60 * 60 * 24 }); sent++; }
      catch(err){
        // the phone switched notifications off, or the hub was removed from it: forget it
        if(err.statusCode === 404 || err.statusCode === 410) await d.ref.delete().catch(()=>{});
        else logger.warn('Push failed', { uid: d.data().uid, status: err.statusCode, error: String(err.body || err) });
      }
    }));
  }
  return sent;
}

// what a bell item says on the phone, and where tapping it goes (same places as the emails)
function notePush(note){
  const kind = noteKindOf(note), who = (note.by && note.by.name) || 'Someone', house = note.houseLabel || '';
  const at = house ? ' · ' + house : '', text = String(note.text || '').replace(/\s+/g, ' ').trim();
  const fromSub = ['subDeclined', 'subNote', 'subWaiting'].includes(kind);
  const url = kind === 'buyerSeen' ? (note.link || 'index.html')
    : kind === 'invReview' ? 'invoices.html' + (note.invoiceId ? '?open=' + encodeURIComponent(note.invoiceId) : '')
    : kind === 'invReady' ? 'invoices.html?tab=ready'
    : kind === 'selPrice' ? 'selections.html?open=' + encodeURIComponent(note.sheetId || '')
    : kind === 'permitsNeeded' ? 'house.html?id=' + encodeURIComponent(note.houseId || '') + '#permitsCard'
    : kind === 'costOver' ? 'house.html?id=' + encodeURIComponent(note.houseId || '') + '#costs'
    : kind === 'serviceNew' ? 'service.html?open=' + encodeURIComponent(note.requestId || '')
    : kind === 'punch' ? 'punch.html?item=' + encodeURIComponent(note.id || '')
    : fromSub ? 'construction.html?house=' + encodeURIComponent(note.houseId || '') + '&task=' + encodeURIComponent(note.taskId || '')
    : 'house.html?id=' + encodeURIComponent(note.houseId || '') + '#notes';
  const title = {
    punch: (note.priority === 'high' ? 'High priority punch item' : 'Punch item for you') + at,
    subDeclined: who + ' declined a job' + at,
    subNote: 'Note from ' + who + at,
    subWaiting: 'Still waiting on a sub' + at,
    permitsNeeded: 'Permits needed' + at,
    serviceNew: 'New service request' + at,
    costOver: 'Cost code over the last build' + at,
    buyerSeen: 'The buyer opened it' + at,
    selPrice: 'A price is needed' + at,
    invReview: 'Invoices to review',
    invReady: 'Invoices ready for QuickBooks',
  }[kind] || who + ' mentioned you' + at;
  return { kind, msg: { title, body: text, url, tag: 'note-' + (note.id || '') } };
}

if(PUSH_ON) exports.pushNoteCreated = onDocumentCreated({ document: 'notes/{noteId}', secrets: [VAPID_PRIVATE_KEY] }, async event=>{
  const note = { ...event.data.data(), id: event.params.noteId };
  const author = (note.by && note.by.uid) || '';
  const uids = (Array.isArray(note.mentions) ? note.mentions : []).filter(u=>u !== author);
  const { kind, msg } = notePush(note);
  const n = await pushTo(uids, kind, msg);
  if(n) logger.info('Pushed a note', { kind, sent: n });
});

// a new comment → everyone it notifies; a reminder coming due (dailyFollowUp sets reminded.<uid> = today) → that person
if(PUSH_ON) exports.pushNoteUpdated = onDocumentUpdated({ document: 'notes/{noteId}', secrets: [VAPID_PRIVATE_KEY] }, async event=>{
  const before = event.data.before.data() || {}, note = { ...(event.data.after.data() || {}), id: event.params.noteId };
  const house = note.houseLabel || (note.houseId ? 'a home' : 'the punch list'), text = String(note.text || '').replace(/\s+/g, ' ').trim();
  const url = note.todo ? 'punch.html?item=' + encodeURIComponent(note.id) : note.houseId ? 'house.html?id=' + encodeURIComponent(note.houseId) + '#notes' : 'punch.html';
  const had = new Set((before.replies || []).map(r=>r.id));
  const fresh = (note.replies || []).filter(r=>r && r.id && !had.has(r.id));
  if(fresh.length === 1 && (note.replies || []).length > (before.replies || []).length){
    const reply = fresh[0], author = (reply.by && reply.by.uid) || '';
    await pushTo((Array.isArray(reply.notify) ? reply.notify : []).filter(u=>u !== author), 'reply',
      { title: ((reply.by && reply.by.name) || 'Someone') + ' commented · ' + house, body: String(reply.text || ''), url, tag: 'note-' + note.id });
  }
  const was = before.reminded || {}, now = note.reminded || {};
  const due = Object.keys(now).filter(u=>now[u] && now[u] !== was[u]);
  if(due.length) await pushTo(due, 'reminder', { title: 'Reminder · ' + house, body: text, url, tag: 'note-' + note.id });
});

if(PUSH_ON) exports.pushChatMessage = onDocumentCreated({ document: 'chats/{chatId}/messages/{msgId}', secrets: [VAPID_PRIVATE_KEY] }, async event=>{
  const m = event.data.data() || {};
  const chat = (await db.collection('chats').doc(event.params.chatId).get()).data() || {};
  const to = (chat.members || []).filter(u=>u !== m.by);
  const title = chat.group ? (chat.title || 'Group chat') + ' · ' + (m.byName || 'Someone') : (m.byName || 'Someone');
  await pushTo(to, 'chat', { title, body: String(m.text || ''), url: 'index.html#chat=' + encodeURIComponent(event.params.chatId), tag: 'chat-' + event.params.chatId });
});

// the Settings page: switch this phone on / off, and send a test
if(PUSH_ON) exports.pushApi = onRequest({ cors: ALLOWED_ORIGINS, maxInstances: 5, secrets: [VAPID_PRIVATE_KEY] }, async (req, res)=>{
  if(req.method !== 'POST'){ res.status(405).json({ error: 'method' }); return; }
  try{
    const who = await staffFromRequest(req);
    if(!who){ res.status(401).json({ error: 'sign-in' }); return; }
    const b = req.body || {};
    const idOf = endpoint=>require('crypto').createHash('sha256').update(String(endpoint)).digest('hex').slice(0, 40);
    if(b.action === 'save'){
      const sub = b.sub || {};
      if(typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || !sub.keys || !sub.keys.p256dh || !sub.keys.auth){ res.status(400).json({ error: 'sub' }); return; }
      await db.collection('push-subs').doc(idOf(sub.endpoint)).set({ uid: who.uid, sub: { endpoint: sub.endpoint, keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) } },
        ua: String(b.ua || '').slice(0, 200), at: new Date().toISOString() });
      res.json({ ok: true }); return;
    }
    if(b.action === 'remove'){
      if(typeof b.endpoint === 'string') await db.collection('push-subs').doc(idOf(b.endpoint)).delete();
      res.json({ ok: true }); return;
    }
    if(b.action === 'test'){
      const sent = await pushTo([who.uid], 'test', { title: 'Alden Homes Hub', body: 'Notifications are working on this device.', url: 'admin.html#mine', tag: 'test' });
      res.json({ sent }); return;
    }
    res.status(400).json({ error: 'action' });
  } catch(err){
    logger.error('pushApi', { error: String(err) });
    res.status(500).json({ error: 'server' });
  }
});

/* ============================================================
   REPEAT ISSUES, SORTED BY AI (owner, 2026-11-16: "a button that has AI scan and sort them … once a month … just sort the newest ones
   that haven't been sorted, so it's more accurate than just key words").
   Each service request's text (its items, else its description — `issueSrc`, the SAME rule as service.html) is cut into separate
   problems by Claude and each problem gets one or more groups from ISSUE_AI_GROUPS (same ids as ISSUE_GROUPS in service.html).
   Saved on the request as aiIssues = { src, at, items:[{ t, g:[ids] }] }. A request is sorted again only when its text changed
   (src differs), so a run only sends the new / edited ones. Runs from the "Sort with AI" button (issuesApi, staff token) and by
   itself at 6:00 on the 1st of every month (issuesMonthly). Last run → settings/service-issues { at, by, sorted }.
   ============================================================ */
const ISSUE_AI_GROUPS = [
  ['gutter', 'Gutters & downspouts', 'gutters, downspouts, water missing or getting behind gutters, drain extensions'],
  ['water', 'Water getting in / pooling', 'water leaking in, pooling, puddles, wet areas, poor pitch causing standing water'],
  ['drywall', 'Drywall cracks & nail pops', 'drywall/ceiling/wall cracks, nail or screw pops, seams, bubbles in drywall'],
  ['doors', 'Doors sticking / need adjusting', 'interior/exterior people doors: sticking, alignment, hinges, locks, knobs, weatherstripping'],
  ['windows', 'Windows, drafts & latches', 'windows, latches, drafts, cold air'],
  ['concrete', 'Concrete & foundation cracks', 'foundation, slabs, porch/garage concrete, cement cracks or chips'],
  ['caulk', 'Caulk & sealing', 'missing or failed caulk or sealant'],
  ['cabinets', 'Cabinets & countertops', 'cabinets, drawers, cabinet doors, countertops, shelving'],
  ['siding', 'Siding & exterior trim', 'siding, soffit, fascia, exterior trim, stone veneer outside'],
  ['roof', 'Roof & flashing', 'roof, shingles, flashing, attic sheathing'],
  ['plumbing', 'Plumbing & faucets', 'faucets, hose bibs, toilets, showers, tubs, sinks, drains, water heater'],
  ['electric', 'Lights, outlets & detectors', 'lights, outlets, switches, fans, smoke/CO detectors, electrical'],
  ['appliance', 'Appliances', 'microwave, range, dishwasher, refrigerator, washer/dryer'],
  ['hvac', 'Heating & cooling', 'furnace, heat pump, AC, ducts, thermostat, vents'],
  ['deck', 'Deck, porch & railings', 'decks, porches, patios, railings, deck boards, steps outside'],
  ['trim', 'Stairs, trim & baseboard', 'interior stairs, treads, nosing, baseboard, casing, molding, banisters'],
  ['paint', 'Paint & touch-ups', 'paint, stain, scratches, touch-ups, construction glue/mess to clean'],
  ['floor', 'Flooring', 'flooring, carpet, tile, LVP, grout'],
  ['garage', 'Garage door', 'overhead garage door and opener'],
  ['yard', 'Yard, trees & grading', 'trees, lawn, seeding, grading, erosion, landscaping'],
  ['other', 'Other', 'none of the above (e.g. questions, fireplace, attic, mirrors)'],
];
const issueSrc = r=>(Array.isArray(r.items) && r.items.some(i=>i && i.text))
  ? r.items.filter(i=>i && i.text).map(i=>String(i.text).trim()).join('\n') : String(r.description || '').trim();
/* SPECIFIC ISSUES (owner, 2026-11-16: "some of these issues are not the same — under doors these are missing installed items … if doors
   sticking is repeatedly happening we can adjust them at final walk-through … I just want to see real repeat issues"): v2 gives every
   problem a SPECIFIC issue name (what is wrong + what part), reused word for word when it's the same problem at another home (the names
   already used are sent with each run), a `kind` (defect | missed | damage | question) and its area (group). After sorting, issues on
   2+ homes get a one-line "check at final walk-through" tip (settings/service-issues.tips[name]). A request sorted by v1 is redone. */
const ISSUE_V = 2;
const ISSUE_KINDS = ['defect', 'missed', 'damage', 'question'];
const ISSUE_SCHEMA = { type: 'object', additionalProperties: false, required: ['requests'], properties: { requests: { type: 'array', items: {
  type: 'object', additionalProperties: false, required: ['id', 'problems'], properties: {
    id: { type: 'string' },
    problems: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['text', 'issue', 'kind', 'group'], properties: {
      text: { type: 'string' }, issue: { type: 'string' }, kind: { type: 'string', enum: ISSUE_KINDS },
      group: { type: 'string', enum: ISSUE_AI_GROUPS.map(g=>g[0]) } } } } } } } } };
const TIP_SCHEMA = { type: 'object', additionalProperties: false, required: ['tips'], properties: { tips: { type: 'array', items: {
  type: 'object', additionalProperties: false, required: ['issue', 'tip'], properties: { issue: { type: 'string' }, tip: { type: 'string' } } } } } };
async function issueSortRun(by){
  const snap = await db.collection('service-requests').get();
  const docs = snap.docs.map(d=>({ id: d.id, ref: d.ref, r: d.data() })).map(x=>({ ...x, src: issueSrc(x.r) }));
  const todo = docs.filter(x=>x.src && !(x.r.aiIssues && x.r.aiIssues.v === ISSUE_V && x.r.aiIssues.src === x.src));
  // issue names already in use (so the same problem keeps the same name)
  const names = new Map();
  docs.forEach(x=>{ if(!todo.includes(x) && x.r.aiIssues && x.r.aiIssues.v === ISSUE_V) (x.r.aiIssues.items || []).forEach(p=>{ if(p.i) names.set(p.i, (names.get(p.i) || 0) + 1); }); });
  let sorted = 0;
  const sdk = require('@anthropic-ai/sdk');
  const Anthropic = sdk.Anthropic || sdk.default || sdk;
  const client = todo.length ? aiClient() : null;
  const ask = async (system, user, schema)=>{
    const msg = await client.messages.stream({ model: INV_MODEL, max_tokens: 16000, output_config: { effort: 'medium', format: { type: 'json_schema', schema } },
      system, messages: [{ role: 'user', content: user }] }).finalMessage();
    if(msg.stop_reason === 'refusal' || msg.stop_reason === 'max_tokens') throw new Error('issues: ' + msg.stop_reason);
    return JSON.parse(msg.content.filter(b=>b.type === 'text').map(b=>b.text).join(''));
  };
  const okG = new Set(ISSUE_AI_GROUPS.map(g=>g[0]));
  for(let i = 0; i < todo.length; i += 15){
    const part = todo.slice(i, i + 15);
    const system = 'You sort homeowner service requests for Alden Homes, a home builder, so the office can spot the SAME problem coming back on different homes and fix it before handover (at the final walk-through) instead of after.\n'
      + 'For each request, split its text into the separate problems it reports (one per item / sentence / bullet; keep one problem whole). Skip greetings, sign-offs, contact details and lines that report no problem.\n'
      + 'For each problem give:\n'
      + '- "text": the homeowner\'s own words for that one problem (copy, don\'t rewrite; drop list markers like "-" or "Interior:").\n'
      + '- "issue": a SHORT, SPECIFIC name for the problem: what is wrong + which part, general enough to match the same problem in another house (no room names, lot numbers or people). Good: "Interior door sticks / rubs", "Door stop missing", "Exterior door lock / deadbolt needs adjusting", "Drywall nail / screw pops", "Drywall crack at ceiling or wall corner", "Water runs behind the gutter", "Downspout doesn\'t reach the ground or drain", "Cabinet door out of alignment", "Window latch doesn\'t lock". Bad (too broad): "Door problem", "Drywall". Bad (too narrow): "Master bath door sticks".\n'
      + '  If two problems are the same thing, give them EXACTLY the same name, also across requests. When an existing name below fits, reuse it word for word; make a new name only for a truly different problem.\n'
      + '- "kind": defect = something built or working wrong (sticks, cracks, leaks, doesn\'t work); missed = an item never installed, left unfinished or missing a part (door stop missing, extension not installed, missing screw); damage = scratched, dented, broken or dirty (incl. construction glue/mess); question = the homeowner asks something without reporting a problem.\n'
      + '- "group": the area it belongs to (by what is wrong, not where it is: a drywall crack above a door is drywall).\n'
      + 'Groups (id - name - what belongs):\n' + ISSUE_AI_GROUPS.map(g=>g.join(' - ')).join('\n')
      + '\n\nIssue names already in use:\n' + ([...names.keys()].sort().join('\n') || '(none yet)');
    const out = await ask(system, part.map(x=>'<request id="' + x.id + '">\n' + x.src.slice(0, 6000) + '\n</request>').join('\n\n'), ISSUE_SCHEMA);
    const at = new Date().toISOString(), batch = db.batch();
    (out.requests || []).forEach(o=>{ const x = part.find(p=>p.id === o.id); if(!x) return;
      const items = (o.problems || []).slice(0, 80).map(p=>({ t: String(p.text || '').trim().slice(0, 600), i: String(p.issue || '').trim().slice(0, 90),
        k: ISSUE_KINDS.includes(p.kind) ? p.kind : 'defect', g: [okG.has(p.group) ? p.group : 'other'] })).filter(p=>p.t && p.i);
      items.forEach(p=>names.set(p.i, (names.get(p.i) || 0) + 1));
      batch.update(x.ref, { aiIssues: { v: ISSUE_V, src: x.src, at, items } }); sorted++; });
    await batch.commit();
  }
  // a walk-through tip for every issue on 2+ homes that has none yet
  const set = (await db.collection('settings').doc('service-issues').get()).data() || {}, tips = { ...(set.tips || {}) };
  if(sorted){
    const homes = new Map();
    (await db.collection('service-requests').get()).docs.forEach(d=>{ const r = d.data(), a = r.aiIssues; if(!a || a.v !== ISSUE_V) return;
      const home = r.houseId || String(r.address || r.name || d.id).toLowerCase();
      (a.items || []).forEach(p=>{ if(p.k === 'question') return; if(!homes.has(p.i)) homes.set(p.i, new Set()); homes.get(p.i).add(home); }); });
    const want = [...homes.entries()].filter(([n, h])=>h.size >= 2 && !tips[n]).map(([n])=>n);
    if(want.length){
      const out = await ask('You help Alden Homes, a home builder, catch repeat warranty problems before the buyer moves in. For each issue name, write ONE short, practical line (max 20 words) saying what to check or adjust at the final walk-through (or just before) so it doesn\'t come back as a service request. Plain words, no fluff.',
        want.map(n=>'- ' + n).join('\n'), TIP_SCHEMA);
      (out.tips || []).forEach(t=>{ if(want.includes(t.issue) && t.tip) tips[t.issue] = String(t.tip).slice(0, 200); });
    }
  }
  await db.collection('settings').doc('service-issues').set({ at: new Date().toISOString(), by, sorted, waiting: todo.length - sorted, tips }, { merge: true });
  return { sorted, of: todo.length };
}
if(ASSISTANT_ON){
  exports.issuesApi = onRequest({ cors: ALLOWED_ORIGINS, maxInstances: 3, timeoutSeconds: 300, memory: '512MiB', secrets: [ANTHROPIC_API_KEY] }, async (req, res)=>{
    if(req.method !== 'POST'){ res.status(405).json({ error: 'method' }); return; }
    try{
      const who = await staffFromRequest(req);
      if(!who){ res.status(401).json({ error: 'sign-in' }); return; }
      if(!(await hubAccess(who)).can('service')){ res.status(403).json({ error: 'access' }); return; }
      if((req.body || {}).action === 'sort'){ res.json(await issueSortRun(String(who.name || String(who.email || '').split('@')[0] || 'Someone').slice(0, 60))); return; }
      res.status(400).json({ error: 'action' });
    } catch(err){
      logger.error('issuesApi', { error: String(err) });
      res.status(500).json({ error: 'server', detail: String(err.message || err).slice(0, 200) });
    }
  });
  exports.issuesMonthly = onSchedule({ schedule: '0 6 1 * *', timeZone: TIME_ZONE, timeoutSeconds: 540, secrets: [ANTHROPIC_API_KEY] }, async ()=>{
    try{ const r = await issueSortRun('Monthly'); logger.info('issuesMonthly', r); }
    catch(err){ logger.error('issuesMonthly', { error: String(err) }); }
  });
}
