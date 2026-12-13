// Optional: link from your own computer instead of the dashboard.
import { redisFromEnv } from '../lib/redis.mjs';
import { connectWA, sleep } from './wa.mjs';

const phone = (process.env.WA_PHONE || '').replace(/\D/g, '');
if (!phone) { console.error('Set WA_PHONE with country code, e.g. 919876543210'); process.exit(1); }
const redis = redisFromEnv();
await redis.del('wa:creds');
console.log('Connecting to WhatsApp...');
const sock = await connectWA(redis, {
  pairPhone: phone,
  timeoutMs: 5 * 60 * 1000,
  onCode: (code) => console.log('\n=== PAIRING CODE:', code, '===\nWhatsApp > Settings > Linked devices > Link a device > Link with phone number instead\n'),
});
console.log('Linked! Saving session...');
await sleep(8000);
sock.end(undefined);
process.exit(0);
