// Runs every 5 minutes on GitHub Actions: check mailbox -> send matching invoices on WhatsApp.
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { redisFromEnv, DEFAULT_CONFIG } from '../lib/redis.mjs';
import { connectWA, isLinked, toJid, sleep } from './wa.mjs';

const MAX_PER_RUN = 10;   // mails handled per run (keeps runs short)
const MAX_ATTEMPTS = 3;   // give up on a mail after this many failed sends

const redis = redisFromEnv();
const cfgRaw = await redis.get('config');
const cfg = { ...DEFAULT_CONFIG, ...(cfgRaw ? JSON.parse(cfgRaw) : {}) };
await redis.set('lastRun', new Date().toISOString());

const addLog = (entry) =>
  redis.pipeline([
    ['LPUSH', 'log', JSON.stringify({ at: new Date().toISOString(), ...entry })],
    ['LTRIM', 'log', 0, 99],
  ]);

// ---------- 1. Read new mail over IMAP ----------
const imap = new ImapFlow({
  host: process.env.IMAP_HOST,
  port: Number(process.env.IMAP_PORT || 993),
  secure: (process.env.IMAP_SECURE || 'true') !== 'false',
  auth: { user: process.env.IMAP_USER, pass: process.env.IMAP_PASS },
  logger: false,
});

const plan = []; // [{uid, job|null}]
let lastUid = 0;

try { await imap.connect(); } catch (e) {
  await addLog({ status: 'error', msg: 'Mailbox login failed. Check IMAP_HOST, IMAP_USER and IMAP_PASS, and that IMAP is enabled.' });
  console.error('IMAP connection failed');
  process.exit(1);
}
const lock = await imap.getMailboxLock('INBOX');
try {
  const validity = String(imap.mailbox.uidValidity);
  const [storedValidity, storedLast] = await redis.mget(['uidValidity', 'lastUid']);
  if (!storedLast || storedValidity !== validity) {
    // First run (or mailbox was rebuilt): remember "now" so old mail is never re-sent.
    await redis.pipeline([
      ['SET', 'uidValidity', validity],
      ['SET', 'lastUid', String(imap.mailbox.uidNext - 1)],
    ]);
    await addLog({ status: 'info', msg: 'First run: starting from the newest mail. Older mail is ignored.' });
    console.log('Baseline saved. Nothing to send this time.');
    lock.release(); await imap.logout(); process.exit(0);
  }
  lastUid = Number(storedLast);

  const found = (await imap.search({ uid: `${lastUid + 1}:*` }, { uid: true })) || [];
  const uids = found.filter((u) => u > lastUid).sort((a, b) => a - b).slice(0, MAX_PER_RUN);

  for (const uid of uids) {
    const msg = await imap.fetchOne(String(uid), { source: true }, { uid: true });
    const mail = await simpleParser(msg.source);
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
    if (!atts.length) {
      await addLog({ status: 'skipped', from, subject, msg: 'Matched, but has no attachment' });
      plan.push({ uid, job: null });
      continue;
    }
    plan.push({ uid, job: { from, subject, atts, reason: senderHit ? 'sender' : 'keyword' } });
  }
} finally {
  lock.release();
  await imap.logout().catch(() => {});
}

// ---------- 2. Send on WhatsApp (connect only if there is something to send) ----------
let advanceTo = lastUid;
const jobs = plan.filter((p) => p.job);

if (jobs.length && !cfg.recipients.length) {
  await addLog({ status: 'error', msg: 'Invoices found but no recipient numbers are set in the dashboard.' });
  console.error('No recipients configured.');
  process.exit(1);
}

let sock = null;
try {
  if (jobs.length) {
    if (!(await isLinked(redis))) throw new Error('WhatsApp is not linked yet. Open the dashboard and link it. This mail will be sent after linking.');
    sock = await connectWA(redis);
    await sleep(3000); // let the session settle before sending
  }

  for (const { uid, job } of plan) {
    if (!job) { advanceTo = uid; continue; }
    try {
      for (const att of job.atts) {
        const fileName = att.filename || 'invoice.pdf';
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
            } catch (e) { console.log('Number lookup skipped:', e.message); }
            try {
              await sock.sendMessage(target, {
                document: att.content,
                mimetype: att.contentType || 'application/pdf',
                fileName,
                caption,
              });
            } catch (e) {
              // Plain text still works when documents are refused; report which step failed.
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
      }
      advanceTo = uid;
      await redis.del(`fail:${uid}`);
    } catch (e) {
      const n = await redis.incr(`fail:${uid}`);
      await addLog({ status: 'error', from: job.from, subject: job.subject, msg: `${e.message} (attempt ${n}/${MAX_ATTEMPTS})` });
      if (n >= MAX_ATTEMPTS) { advanceTo = uid; continue; } // give up on this mail
      break; // retry on the next run, keep order
    }
  }
} catch (e) {
  await addLog({ status: 'error', msg: e.message });
  console.error('Run stopped:', e.message);
} finally {
  if (advanceTo > lastUid) await redis.set('lastUid', String(advanceTo));
  if (sock) { await sleep(4000); sock.end(undefined); }
}
process.exit(0);
