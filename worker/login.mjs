// Run ONCE on your computer to link WhatsApp. Usage (Mac/Linux):
//   UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... WA_PHONE=919876543210 node login.mjs
import { redisFromEnv } from '../lib/redis.mjs';
import { connectWA, sleep } from './wa.mjs';

const phone = (process.env.WA_PHONE || '').replace(/\D/g, '');
if (!phone) { console.error('Set WA_PHONE to the number you are linking, with country code, e.g. 919876543210'); process.exit(1); }

const redis = redisFromEnv();
console.log('Connecting to WhatsApp...');
const sock = await connectWA(redis, { pairPhone: phone, timeoutMs: 5 * 60 * 1000 });
console.log('Linked! Saving session...');
await sleep(8000);
sock.end(undefined);
console.log('Done. You can close this and let GitHub Actions take over.');
process.exit(0);
