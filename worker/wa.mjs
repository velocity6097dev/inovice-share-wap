// WhatsApp (unofficial, Baileys) helpers. Login state is kept in Upstash Redis so
// every GitHub Actions run can reuse the same linked-device session.
import * as baileys from '@whiskeysockets/baileys';
import pino from 'pino';

const makeWASocket =
  (typeof baileys.default === 'function' ? baileys.default : baileys.default?.default) || baileys.makeWASocket;
const { BufferJSON, initAuthCreds, proto, DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore, Browsers } = baileys;

const logger = pino({ level: 'silent' });

async function useRedisAuthState(redis, prefix = 'wa:') {
  const credsKey = prefix + 'creds';
  const raw = await redis.get(credsKey);
  const creds = raw ? JSON.parse(raw, BufferJSON.reviver) : initAuthCreds();

  const keys = {
    get: async (type, ids) => {
      const data = {};
      if (!ids.length) return data;
      const vals = await redis.mget(ids.map((id) => `${prefix}key:${type}:${id}`));
      ids.forEach((id, i) => {
        let v = vals[i] ? JSON.parse(vals[i], BufferJSON.reviver) : null;
        if (type === 'app-state-sync-key' && v) v = proto.Message.AppStateSyncKeyData.fromObject(v);
        data[id] = v;
      });
      return data;
    },
    set: async (data) => {
      const cmds = [];
      for (const type in data) {
        for (const id in data[type]) {
          const k = `${prefix}key:${type}:${id}`;
          const v = data[type][id];
          cmds.push(v ? ['SET', k, JSON.stringify(v, BufferJSON.replacer)] : ['DEL', k]);
        }
      }
      if (cmds.length) await redis.pipeline(cmds);
    },
  };

  return {
    state: { creds, keys },
    saveCreds: () => redis.set(credsKey, JSON.stringify(creds, BufferJSON.replacer)),
  };
}

export async function connectWA(redis, { pairPhone, timeoutMs = 90000 } = {}) {
  const { state, saveCreds } = await useRedisAuthState(redis);
  const { version } = await fetchLatestBaileysVersion();

  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; reject(new Error('WhatsApp connection timed out')); }
    }, timeoutMs);

    const start = () => {
      const sock = makeWASocket({
        version,
        auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
        logger,
        browser: Browsers.ubuntu('Chrome'),
        markOnlineOnConnect: false,
        syncFullHistory: false,
      });
      sock.ev.on('creds.update', saveCreds);

      if (pairPhone && !state.creds.registered) {
        setTimeout(async () => {
          try {
            const code = await sock.requestPairingCode(pairPhone);
            console.log('\n=== PAIRING CODE:', code, '===');
            console.log('WhatsApp Business app > Settings > Linked devices > Link a device > Link with phone number instead\n');
          } catch (e) { console.error('Could not get pairing code:', e.message); }
        }, 3000);
      }

      sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
        if (connection === 'open' && !settled) {
          settled = true; clearTimeout(timer); resolve(sock);
        }
        if (connection === 'close') {
          const code = lastDisconnect?.error?.output?.statusCode;
          if (code === DisconnectReason.loggedOut) {
            if (!settled) { settled = true; clearTimeout(timer); reject(new Error('WhatsApp logged out. Run login.mjs again.')); }
            return;
          }
          if (!settled) start(); // e.g. "restart required" right after pairing
        }
      });
    };
    start();
  });
}

export const toJid = (num) => `${String(num).replace(/\D/g, '')}@s.whatsapp.net`;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
