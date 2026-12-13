// Tiny Upstash Redis REST client (no dependencies). Used by the dashboard and the worker.
export function redisClient(url, token) {
  if (!url || !token) throw new Error('UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN missing');
  const base = url.replace(/\/$/, '');
  const post = async (path, body) => {
    const r = await fetch(base + path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await r.json();
    if (!r.ok || (j && j.error)) throw new Error(`Redis error: ${j?.error || r.status}`);
    return j;
  };
  const cmd = async (...args) => (await post('', args)).result;
  return {
    cmd,
    get: (k) => cmd('GET', k),
    set: (k, v) => cmd('SET', k, v),
    del: (k) => cmd('DEL', k),
    mget: (keys) => cmd('MGET', ...keys),
    incr: (k) => cmd('INCR', k),
    pipeline: async (cmds) => (await post('/pipeline', cmds)).map((x) => x.result),
  };
}

export function redisFromEnv() {
  return redisClient(process.env.UPSTASH_REDIS_REST_URL, process.env.UPSTASH_REDIS_REST_TOKEN);
}

export const DEFAULT_CONFIG = {
  senders: [],
  keywords: ['invoice', 'tax invoice', 'bill'],
  recipients: [],
  onlyPdf: true,
  excludeKeywords: ['fiin'], // mails/files whose subject or file name has one of these are never forwarded
  skipDuplicates: true,      // the same invoice number is forwarded only once
};
