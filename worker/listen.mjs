// Live mail listener (runs on GitHub Actions, replaces the old 5-minute check).
//
// It keeps ONE connection to your mailbox open and waits. The mail server tells us the moment a
// new mail arrives (IMAP IDLE); only then do we open it, look for an invoice and send it on WhatsApp.
// A GitHub job can live for at most 6 hours, so this process runs ~5h50m, starts its own
// replacement, and exits. A schedule in listen.yml only restarts it if the chain ever breaks.
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { randomUUID, createHash } from 'node:crypto';
import { redisFromEnv, DEFAULT_CONFIG } from '../lib/redis.mjs';
import { connectWA, isLinked, toJid, sleep } from './wa.mjs';

const RUN_MS = Number(process.env.RUN_MINUTES || 350) * 60_000;
const BEAT_MS = 60_000;            // heartbeat so the dashboard can show "Live"
const BEAT_TTL = 150;              // seconds; the listener counts as offline after this
const MAX_PER_SWEEP = 10;          // mails handled per pass (keeps each pass short)
const MAX_ATTEMPTS = 3;            // give up on a mail after this many failed sends
const SAFETY_MS = Number(process.env.SAFETY_SWEEP_MINUTES ?? 10) * 60_000; // quiet backstop, 0 = off
const NO_IDLE_POLL_MS = 60_000;    // only used if the mail server has no instant-alert support
const RETRY_STEPS = [2, 5, 10].map((m) => m * 60_000);
const IDLE_RESTART_MS = Number(process.env.IDLE_RESTART_SECONDS || 60) * 1000; // re-arm IDLE this often: many mail servers cut a silent connection after 2-5 min
const SOCKET_TIMEOUT_MS = 2 * 60_000;   // a dead connection is noticed (and replaced) within about 2 minutes
const RECONNECT_STEPS = [1, 3, 8, 15, 30, 60].map((s) => s * 1000); // first retry is almost instant
const SHOW_RECONNECT_AFTER_MS = 20_000; // a quick reconnect is invisible; the dashboard only says "reconnecting" after this
const DEDUPE_TTL_S = 90 * 24 * 3600;    // remember a forwarded invoice number for 90 days
const SENDING_TTL_S = 300;              // lock held while one copy is being sent

const redis = redisFromEnv();
const id = randomUUID().slice(0, 8);
const startedAt = Date.now();
const say = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------- activity log (shown in the dashboard) ----------
const addLog = (entry) =>
  redis
    .pipeline([
      ['LPUSH', 'log', JSON.stringify({ at: new Date().toISOString(), ...entry })],
      ['LTRIM', 'log', 0, 99],
    ])
    .catch((e) => say('log write failed:', e.message));

const lastLogged = new Map();
async function addLogOnce(key, entry, everyMs = 60 * 60_000) {
  if (Date.now() - (lastLogged.get(key) || 0) < everyMs) return;
  lastLogged.set(key, Date.now());
  await addLog(entry);
}

// ---------- shared state ----------
let stopping = null;
let stopNow;
const stopped = new Promise((r) => (stopNow = r));
const stop = (reason) => { if (!stopping) { stopping = reason; stopNow(); } };

let client = null; // the connected mailbox, or null while (re)connecting
const live = { idle: null, status: 'starting', lastCheck: null, lastMail: null, downSince: null };
const shownStatus = () =>
  !live.downSince ? live.status
    : live.status === 'listening' && Date.now() - live.downSince < SHOW_RECONNECT_AFTER_MS ? 'listening'
    : 'reconnecting';

// ---------- heartbeat / single-instance lock ----------
const beatBody = () =>
  JSON.stringify({ id, since: startedAt, at: Date.now(), idle: live.idle, status: shownStatus(), lastCheck: live.lastCheck, lastMail: live.lastMail });

const claim = async () => (await redis.cmd('SET', 'listener:beat', beatBody(), 'NX', 'EX', BEAT_TTL)) === 'OK';

async function beat() {
  const [cur, sweepReq] = await redis.pipeline([['GET', 'listener:beat'], ['GET', 'sweep:request']]);
  if (cur) {
    try { if (JSON.parse(cur).id !== id) { say('Another listener took over.'); stop('replaced'); return; } } catch { /* ignore */ }
  }
  await redis.cmd('SET', 'listener:beat', beatBody(), 'EX', BEAT_TTL);
  if (sweepReq) { await redis.del('sweep:request'); say('Manual check requested.'); trigger('manual'); }
}

async function release() {
  try {
    const cur = await redis.get('listener:beat');
    if (cur && JSON.parse(cur).id === id) await redis.del('listener:beat');
  } catch { /* ignore */ }
}

// ---------- processing new mail ----------
let sweeping = false;
let again = false;
let sweepDone = Promise.resolve();
let retryTimer = null;
let retryStep = 0;

function trigger(reason) {
  if (!client || stopping) return;
  if (sweeping) { again = true; return; }
  sweeping = true;
  sweepDone = (async () => {
    try {
      do { again = false; await sweep(reason); } while (again && !stopping);
    } catch (e) {
      say('Pass failed:', e.message);
      await addLogOnce('sweep:' + e.message, { status: 'error', msg: e.message }, 30 * 60_000);
      scheduleRetry();
    } finally { sweeping = false; }
  })();
}

function scheduleRetry() {
  clearTimeout(retryTimer);
  const ms = RETRY_STEPS[Math.min(retryStep, RETRY_STEPS.length - 1)];
  retryStep++;
  retryTimer = setTimeout(() => trigger('retry'), ms);
}

async function loadConfig() {
  const raw = await redis.get('config');
  return { ...DEFAULT_CONFIG, ...(raw ? JSON.parse(raw) : {}) };
}

async function linkBusy() {
  const raw = await redis.get('link:request');
  if (!raw) return false;
  try { return Date.now() - JSON.parse(raw).at < 6 * 60_000; } catch { return true; }
}

async function sweep(reason) {
  const c = client;
  if (!c) return;
  const cfg = await loadConfig();
  const found = await readNewMail(c, cfg);
  live.lastCheck = Date.now();
  if (found.baseline) return;
  if (found.plan.length) { live.lastMail = Date.now(); say(`${found.plan.length} new mail(s) found (${reason}).`); }
  const out = await deliver(found.plan, cfg, found.lastUid);
  if (out.retry) scheduleRetry(); else retryStep = 0;
}

// Step 1: read mail newer than the last one we handled and decide what to forward.
async function readNewMail(c, cfg) {
  const plan = []; // [{uid, job|null}]
  const lock = await c.getMailboxLock('INBOX'); // keep this short: IDLE cannot run while a lock is held
  try {
    const validity = String(c.mailbox.uidValidity);
    const [storedValidity, storedLast] = await redis.mget(['uidValidity', 'lastUid']);
    if (!storedLast || storedValidity !== validity) {
      await redis.pipeline([['SET', 'uidValidity', validity], ['SET', 'lastUid', String(c.mailbox.uidNext - 1)]]);
      await addLog({ status: 'info', msg: 'First start: only mail that arrives from now on is forwarded. Older mail is ignored.' });
      say('Baseline saved.');
      return { baseline: true, plan, lastUid: 0 };
    }
    const lastUid = Number(storedLast);

    const hits = (await c.search({ uid: `${lastUid + 1}:*` }, { uid: true })) || [];
    const uids = hits.filter((u) => u > lastUid).sort((a, b) => a - b).slice(0, MAX_PER_SWEEP);

    for (const uid of uids) {
      let mail;
      try {
        const msg = await c.fetchOne(String(uid), { source: true }, { uid: true });
        if (!msg?.source) { plan.push({ uid, job: null }); continue; } // deleted before we could read it
        mail = await simpleParser(msg.source);
      } catch (e) {
        await addLog({ status: 'error', msg: `Could not read a mail (${e.message}). It was skipped.` });
        plan.push({ uid, job: null });
        continue;
      }
      const from = (mail.from?.value?.[0]?.address || '').toLowerCase();
      const subject = mail.subject || '(no subject)';

      const atts = (mail.attachments || []).filter((a) => {
        if (!a.content?.length) return false;
        const isPdf = a.contentType === 'application/pdf' || /\.pdf$/i.test(a.filename || '');
        if (cfg.onlyPdf) return isPdf;
        return isPdf || a.contentDisposition === 'attachment';
      });

      const senderHit = cfg.senders.some((s) => s && from.includes(s.toLowerCase()));
      const hay = [subject, ...(mail.attachments || []).map((a) => a.filename || '')].join(' ').toLowerCase();
      const keywordHit = cfg.keywords.some((k) => k && hay.includes(k.toLowerCase()));

      if (!(senderHit || keywordHit)) { plan.push({ uid, job: null }); continue; }

      // Words that must NOT be forwarded (for example "fiin"): checked in the subject and in each file name.
      const excl = (cfg.excludeKeywords || []).map((k) => String(k).toLowerCase()).filter(Boolean);
      const bad = (t) => excl.find((k) => String(t).toLowerCase().includes(k));
      const subjectBad = bad(subject);
      if (subjectBad) {
        await addLog({ status: 'skipped', from, subject, msg: `Not forwarded: the subject contains "${subjectBad}"` });
        plan.push({ uid, job: null });
        continue;
      }
      const wanted = atts.filter((a) => !bad(a.filename || ''));
      if (atts.length && !wanted.length) {
        await addLog({ status: 'skipped', from, subject, msg: `Not forwarded: the file name contains "${bad(atts[0].filename || '')}"` });
        plan.push({ uid, job: null });
        continue;
      }
      if (!wanted.length) {
        await addLog({ status: 'skipped', from, subject, msg: 'Matched, but has no attachment' });
        plan.push({ uid, job: null });
        continue;
      }
      plan.push({ uid, job: { from, subject, atts: wanted, reason: senderHit ? 'sender' : 'keyword' } });
    }
    return { baseline: false, plan, lastUid };
  } finally {
    lock.release();
  }
}

// An invoice is identified by its number (9-12 digits, like 1200677961) found in the file name, then the
// subject. If there is no number, an identical file (same bytes) counts as the same invoice.
const NUM = /(?<![0-9])[0-9]{9,12}(?![0-9])/;
function invoiceKey(att, subject) {
  const m = (att.filename || '').match(NUM) || String(subject || '').match(NUM);
  if (m) return { key: 'sent:inv:' + m[0], label: 'invoice ' + m[0] };
  const h = createHash('sha256').update(att.content).digest('hex').slice(0, 32);
  return { key: 'sent:pdf:' + h, label: 'this file' };
}

// Step 2: send on WhatsApp (connects only when there is something to send).
async function deliver(plan, cfg, lastUid) {
  const jobs = plan.filter((p) => p.job);
  let advanceTo = lastUid;
  let retry = false;
  let sock = null;

  try {
    if (jobs.length) {
      let blocked = null;
      if (!cfg.recipients.length) blocked = 'Invoices found but no recipient numbers are set in the dashboard. They will be sent once you add a number.';
      else if (await linkBusy()) blocked = 'WhatsApp is being linked right now. Sending will continue when it is done.';
      else if (!(await isLinked(redis))) blocked = 'WhatsApp is not linked yet. Open the dashboard and link it. This mail will be sent after linking.';
      if (blocked) {
        // Keep the mails where they are: nothing is advanced, so nothing is lost.
        for (const p of plan) { if (p.job) break; advanceTo = p.uid; }
        await addLogOnce('blocked:' + blocked, { status: 'error', msg: blocked }, 30 * 60_000);
        retry = true;
        return { retry };
      }
      sock = await connectWA(redis);
      await sleep(3000); // let the session settle before sending
    }

    for (const { uid, job } of plan) {
      if (!job) { advanceTo = uid; continue; }
      try {
        for (const att of job.atts) {
          const fileName = att.filename || 'invoice.pdf';
          const dup = invoiceKey(att, job.subject);
          let claimed = false;
          if (cfg.skipDuplicates !== false) {
            // First copy wins: later mails with the same invoice number are not sent again.
            const got = await redis.cmd('SET', dup.key, 'sending', 'NX', 'EX', SENDING_TTL_S);
            if (got !== 'OK') {
              await addLog({ status: 'skipped', from: job.from, subject: job.subject, file: fileName, msg: `Duplicate: ${dup.label} was already forwarded, so this copy was not sent` });
              say(`Duplicate skipped (${dup.label}).`);
              continue;
            }
            claimed = true;
          }
          let sentOk = false;
          try {
          const caption = `Invoice received\nFrom: ${job.from}\nSubject: ${job.subject}`;
          let okCount = 0;
          const problems = [];
          for (const num of cfg.recipients) {
            const tag = '...' + String(num).slice(-4);
            let target = toJid(num);
            try {
              // Look the number up first. If the lookup itself fails, still try to send directly.
              try {
                const [hit] = (await sock.onWhatsApp(String(num).replace(/\D/g, ''))) || [];
                if (hit && hit.exists === false) { problems.push(`${tag} is not on WhatsApp (check the country code)`); continue; }
                if (hit?.jid) target = hit.jid;
              } catch (e) { say('Number lookup skipped:', e.message); }
              try {
                await sock.sendMessage(target, {
                  document: att.content,
                  mimetype: att.contentType || 'application/pdf',
                  fileName,
                  caption,
                });
              } catch (e) {
                problems.push(`${tag}: sending the file failed (${e.message}, status ${e.output?.statusCode ?? e.data ?? 'n/a'})`);
                continue;
              }
              okCount++;
            } catch (e) {
              problems.push(`${tag}: ${e.message}`);
            }
            await sleep(4000 + Math.random() * 4000); // human-like gap between sends
          }
          if (!okCount) throw new Error('Could not send to any number. ' + problems.join('; '));
          if (problems.length) await addLog({ status: 'error', from: job.from, subject: job.subject, msg: 'Some numbers failed: ' + problems.join('; ') });
          await addLog({ status: 'sent', from: job.from, subject: job.subject, file: fileName, to: okCount + ' number(s)' });
          sentOk = true;
          } finally {
            if (claimed) {
              // Sent: remember it for 90 days. Failed: free the lock so the retry can send it.
              if (sentOk) await redis.cmd('SET', dup.key, 'sent', 'EX', DEDUPE_TTL_S).catch(() => {});
              else await redis.del(dup.key).catch(() => {});
            }
          }
        }
        advanceTo = uid;
        await redis.del(`fail:${uid}`);
      } catch (e) {
        const n = await redis.incr(`fail:${uid}`);
        await addLog({ status: 'error', from: job.from, subject: job.subject, msg: `${e.message} (attempt ${n}/${MAX_ATTEMPTS})` });
        if (n >= MAX_ATTEMPTS) { advanceTo = uid; continue; } // give up on this mail
        retry = true;
        break; // try again shortly, keep order
      }
    }
  } catch (e) {
    await addLogOnce('deliver:' + e.message, { status: 'error', msg: e.message }, 30 * 60_000);
    say('Sending stopped:', e.message);
    retry = true;
  } finally {
    if (advanceTo > lastUid) await redis.set('lastUid', String(advanceTo));
    if (sock) { await sleep(4000); try { sock.end(undefined); } catch { /* ignore */ } }
  }
  return { retry };
}

// ---------- the mailbox connection ----------
async function session() {
  const c = new ImapFlow({
    host: process.env.IMAP_HOST,
    port: Number(process.env.IMAP_PORT || 993),
    secure: (process.env.IMAP_SECURE || 'true') !== 'false',
    auth: { user: process.env.IMAP_USER, pass: process.env.IMAP_PASS },
    logger: false,
    maxIdleTime: IDLE_RESTART_MS,      // re-arm IDLE every minute so the server never sees a silent connection
    socketTimeout: SOCKET_TIMEOUT_MS,  // notice a dead connection quickly
    autoIdleDelay: 2000,
  });
  let lastErr = null;
  c.on('error', (e) => { lastErr = e; say('Mailbox connection error:', e.message); });
  c.on('exists', ({ count, prevCount }) => { if (count > prevCount) { say('Mail server: new mail.'); trigger('new-mail'); } });
  const closed = new Promise((r) => c.once('close', r));

  try {
    await c.connect();
    await c.mailboxOpen('INBOX');
  } catch (e) {
    try { c.close(); } catch { /* ignore */ }
    if (e.authenticationFailed) throw new Error('Mailbox login failed. Check IMAP_HOST, IMAP_USER and IMAP_PASS, and that IMAP is enabled.');
    throw new Error('Could not reach the mailbox: ' + e.message);
  }

  client = c;
  live.downSince = null;
  live.idle = c.capabilities.has('IDLE');
  live.status = 'listening';
  say(live.idle ? 'Connected. Waiting for new mail (instant mode).' : 'Connected. Server has no IDLE, checking every minute.');
  if (!live.idle) await addLogOnce('noidle', { status: 'info', msg: 'Your mail server cannot send instant alerts, so the inbox is checked every minute instead.' }, 6 * 3600_000);
  const connectedAt = Date.now();
  beat().catch(() => {}); // show "Live" on the dashboard right away

  trigger('startup'); // catch up on anything that arrived while no listener was running
  const everyMs = live.idle ? SAFETY_MS : NO_IDLE_POLL_MS;
  const backstop = everyMs > 0 ? setInterval(() => trigger('backstop'), everyMs) : null;

  try {
    await Promise.race([closed, stopped]);
  } finally {
    if (backstop) clearInterval(backstop);
    client = null;
    await Promise.race([c.logout().catch(() => {}), sleep(5000)]);
    try { c.close(); } catch { /* ignore */ }
  }
  if (!stopping) {
    const err = new Error(lastErr ? lastErr.message : 'The connection to the mail server was closed');
    err.stayedUp = Date.now() - connectedAt;
    throw err;
  }
}

async function startNextListener() {
  const { GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_REF_NAME } = process.env;
  if (!GITHUB_TOKEN || !GITHUB_REPOSITORY) return say('No GITHUB_TOKEN here; not starting a next listener.');
  try {
    const r = await fetch(`https://api.github.com/repos/${GITHUB_REPOSITORY}/actions/workflows/listen.yml/dispatches`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GITHUB_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'invoice-forwarder',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ref: GITHUB_REF_NAME || 'main' }),
    });
    if (r.status !== 204) throw new Error('GitHub returned ' + r.status);
    say('Next listener started.');
  } catch (e) {
    await addLog({ status: 'error', msg: `Could not start the next listener (${e.message}). The safety schedule will start it within 30 minutes, or press Start listener in the dashboard.` });
  }
}

// ---------- main ----------
process.on('SIGTERM', () => stop('signal'));
process.on('SIGINT', () => stop('signal'));
process.on('unhandledRejection', (e) => say('Unhandled:', e?.message || e));
process.on('uncaughtException', (e) => say('Uncaught:', e?.message || e));

try {
  if (!(await claim())) {
    await sleep(15_000);
    if (!(await claim())) { say('Another listener is already running. Nothing to do.'); process.exit(0); }
  }
} catch (e) {
  console.error('Could not reach the database (Upstash):', e.message);
  process.exit(1);
}
say(`Listener ${id} started.`);
await addLog({ status: 'info', msg: 'Listener started. New mail is picked up the moment it arrives.' });

const beatTimer = setInterval(() => beat().catch((e) => say('Heartbeat failed:', e.message)), BEAT_MS);
const rotateTimer = setTimeout(() => stop('rotate'), RUN_MS);

let failures = 0;
while (!stopping) {
  try {
    await session();
    failures = 0;
  } catch (e) {
    if (stopping) break;
    if (!live.downSince) live.downSince = Date.now();
    failures = e.stayedUp > 120_000 ? 1 : failures + 1;
    const loginProblem = /login failed/i.test(e.message);
    const wait = loginProblem ? 120_000 : RECONNECT_STEPS[Math.min(failures - 1, RECONNECT_STEPS.length - 1)];
    const up = e.stayedUp != null ? ` (it had been up ${Math.round(e.stayedUp / 1000)}s)` : '';
    say(`${e.message}${up}. Retrying in ${Math.round(wait / 1000)}s.`);
    await addLogOnce('session:' + e.message, { status: 'error', msg: e.message });
    await Promise.race([sleep(wait), stopped]);
  }
}

clearInterval(beatTimer);
clearTimeout(rotateTimer);
clearTimeout(retryTimer);
await Promise.race([sweepDone, sleep(120_000)]); // let a send in progress finish
await release();
if (stopping === 'rotate') await startNextListener();
say('Listener stopped:', stopping);
process.exit(0);
