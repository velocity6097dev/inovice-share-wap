// Started from the dashboard (GitHub Action "Link WhatsApp"). The pairing code goes to Redis only,
// never to the public log.
import { redisFromEnv } from '../lib/redis.mjs';
import { connectWA, sleep } from './wa.mjs';

const redis = redisFromEnv();
const raw = await redis.get('link:request');
const req = raw ? JSON.parse(raw) : null;
if (!req?.phone) { console.log('No link request found.'); process.exit(0); }

const setStatus = (status, msg = '') =>
  redis.pipeline([['SET', 'link:status', JSON.stringify({ status, msg, at: Date.now() })]]);

try {
  await redis.pipeline([['DEL', 'wa:creds'], ['DEL', 'link:code']]);
  await setStatus('starting');
  const sock = await connectWA(redis, {
    pairPhone: req.phone,
    timeoutMs: 4 * 60 * 1000,
    onCode: async (code) => {
      await redis.cmd('SET', 'link:code', code, 'EX', 240);
      await setStatus('code');
    },
  });
  await sleep(8000); // let WhatsApp finish syncing keys
  await setStatus('linked');
  sock.end(undefined);
  console.log('Linked.');
} catch (e) {
  await setStatus('failed', e.message);
  console.error('Linking failed:', e.message);
}
await redis.del('link:request');
process.exit(0);
