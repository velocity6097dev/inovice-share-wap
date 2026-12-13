import { redisFromEnv, DEFAULT_CONFIG } from '../lib/redis.mjs';

const clean = (arr, fn = (x) => x) =>
  [...new Set((Array.isArray(arr) ? arr : []).map((x) => fn(String(x).trim())).filter(Boolean))].slice(0, 100);

export default async function handler(req, res) {
  const pw = req.headers['x-admin-password'];
  if (!process.env.ADMIN_PASSWORD || pw !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Wrong password' });
  }
  try {
    const redis = redisFromEnv();

    if (req.method === 'POST') {
      const b = req.body || {};
      if (b.action === 'clearLog') {
        await redis.del('log');
        return res.status(200).json({ ok: true });
      }
      const config = {
        senders: clean(b.senders, (s) => s.toLowerCase()),
        keywords: clean(b.keywords, (s) => s.toLowerCase()),
        recipients: clean(b.recipients, (s) => { const d = s.replace(/\D/g, ''); return d.length === 10 ? '91' + d : d; }),
        onlyPdf: b.onlyPdf !== false,
        excludeKeywords: clean(b.excludeKeywords, (s) => s.toLowerCase()),
        skipDuplicates: b.skipDuplicates !== false,
      };
      // Ask a running listener to look at the inbox again, so mail that was waiting on a setting goes out now.
      await redis.pipeline([
        ['SET', 'config', JSON.stringify(config)],
        ['SET', 'sweep:request', String(Date.now()), 'EX', 600],
      ]);
      return res.status(200).json({ ok: true, config });
    }

    const [cfgRaw, logRaw, beatRaw] = await redis.pipeline([
      ['GET', 'config'],
      ['LRANGE', 'log', 0, 99],
      ['GET', 'listener:beat'],
    ]);
    let listener = { alive: false };
    try {
      if (beatRaw) { const { id, ...rest } = JSON.parse(beatRaw); listener = { alive: true, ...rest }; }
    } catch { /* ignore a damaged heartbeat */ }
    return res.status(200).json({
      config: { ...DEFAULT_CONFIG, ...(cfgRaw ? JSON.parse(cfgRaw) : {}) },
      log: (logRaw || []).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean),
      listener,
      now: Date.now(),
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
