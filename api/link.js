import { redisFromEnv } from '../lib/redis.mjs';

async function dispatch(file) {
  const repo = process.env.GITHUB_REPO;
  const token = process.env.GITHUB_TOKEN;
  const ref = process.env.GITHUB_BRANCH || 'main';
  if (!repo || !token) throw new Error('Add GITHUB_TOKEN and GITHUB_REPO in the Vercel settings, then redeploy.');
  const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${file}/dispatches`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'invoice-forwarder',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ref }),
  });
  if (r.status === 204) return;
  if (r.status === 404) throw new Error(`GitHub cannot find .github/workflows/${file} on branch "${ref}" in ${repo}. Check that the file exists in the repo and that GITHUB_REPO is correct.`);
  if (r.status === 401 || r.status === 403) throw new Error('GitHub rejected the token. It needs "Actions: Read and write" permission on this repository.');
  if (r.status === 422) throw new Error(`GitHub says branch "${ref}" or the workflow's manual-run setting is wrong. Set GITHUB_BRANCH if your branch is not "main".`);
  throw new Error(`GitHub returned ${r.status}.`);
}

export default async function handler(req, res) {
  if (!process.env.ADMIN_PASSWORD || req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Wrong password' });
  }
  try {
    const redis = redisFromEnv();

    if (req.method === 'POST') {
      const { action, phone } = req.body || {};
      if (action === 'run' || action === 'start') {
        // A live listener only needs a nudge. If none is running, start one (it checks the inbox as it starts).
        const alive = await redis.get('listener:beat');
        if (alive) {
          if (action === 'run') await redis.cmd('SET', 'sweep:request', String(Date.now()), 'EX', 600);
          return res.status(200).json({ ok: true, mode: action === 'run' ? 'checking' : 'already' });
        }
        await dispatch('listen.yml');
        return res.status(200).json({ ok: true, mode: 'started' });
      }
      if (action === 'link') {
        let digits = String(phone || '').replace(/\D/g, '');
        if (digits.length === 10) digits = '91' + digits; // Indian 10-digit number
        if (digits.length < 11 || digits.length > 15) return res.status(400).json({ error: 'Enter the WhatsApp number with country code, like 919876543210.' });
        await redis.pipeline([
          ['SET', 'link:request', JSON.stringify({ phone: digits, at: Date.now() })],
          ['DEL', 'link:code'],
          ['SET', 'link:status', JSON.stringify({ status: 'queued', at: Date.now() })],
        ]);
        await dispatch('link.yml');
        return res.status(200).json({ ok: true });
      }
      return res.status(400).json({ error: 'Unknown action' });
    }

    const [creds, status, code] = await redis.pipeline([
      ['GET', 'wa:creds'], ['GET', 'link:status'], ['GET', 'link:code'],
    ]);
    return res.status(200).json({
      linked: !!creds && creds.includes('"registered":true'),
      link: status ? JSON.parse(status) : null,
      code: code || null,
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
