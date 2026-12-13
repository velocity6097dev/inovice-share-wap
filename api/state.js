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
      const config = {
        senders: clean(b.senders, (s) => s.toLowerCase()),
        keywords: clean(b.keywords, (s) => s.toLowerCase()),
        recipients: clean(b.recipients, (s) => { const d = s.replace(/\D/g, ''); return d.length === 10 ? '91' + d : d; }),
        onlyPdf: b.onlyPdf !== false,
      };
      await redis.set('config', JSON.stringify(config));
      return res.status(200).json({ ok: true, config });
    }

    const [cfgRaw, lastRun, logRaw] = await redis.pipeline([
      ['GET', 'config'],
      ['GET', 'lastRun'],
      ['LRANGE', 'log', 0, 49],
    ]);
    return res.status(200).json({
      config: cfgRaw ? JSON.parse(cfgRaw) : DEFAULT_CONFIG,
      lastRun,
      log: (logRaw || []).map((l) => JSON.parse(l)),
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
