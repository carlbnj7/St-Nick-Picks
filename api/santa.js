// St. Nick Picks: the one API route.
// Everything secret (who got whom, PINs) stays on this server. The browser
// only ever receives the public room details and, after a correct PIN, that
// one person's own pick.
import { Redis } from '@upstash/redis';
import { createClient } from 'redis';
import crypto from 'node:crypto';

// Find the database keys, whatever prefix Vercel gave them
// (UPSTASH_REDIS_REST_URL, KV_REST_API_URL, STORAGE_KV_REST_API_URL, ...).
const env = process.env;
const findEnv = (...ends) => {
  for (const e of ends) for (const k of Object.keys(env)) if ((k === e || k.endsWith('_' + e)) && env[k]) return env[k];
  return '';
};
const REST_URL = findEnv('UPSTASH_REDIS_REST_URL', 'KV_REST_API_URL');
const REST_TOKEN = findEnv('UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_TOKEN');
const TCP_URL = findEnv('REDIS_URL', 'KV_URL');

// Option 1: Upstash over HTTPS. Option 2: any Redis by its redis:// URL.
const rest = REST_URL && REST_TOKEN ? new Redis({ url: REST_URL, token: REST_TOKEN, automaticDeserialization: false }) : null;
let tcpClient = null;
async function tcp() {
  if (!tcpClient) {
    tcpClient = createClient({ url: TCP_URL });
    tcpClient.on('error', e => console.error('Redis error', e?.message));
    await tcpClient.connect();
  }
  return tcpClient;
}
const live = !!(rest || TCP_URL);

// In-memory stand-in so the app also runs locally without a database.
const mem = new Map();
const hmap = k => { if (!mem.has(k)) mem.set(k, new Map()); return mem.get(k); };
const db = {
  async get(k) { if (rest) return rest.get(k); if (TCP_URL) return (await tcp()).get(k); return mem.get(k) ?? null; },
  async set(k, v, ex) {
    if (rest) return ex ? rest.set(k, v, { ex }) : rest.set(k, v);
    if (TCP_URL) return ex ? (await tcp()).set(k, v, { EX: ex }) : (await tcp()).set(k, v);
    mem.set(k, v);
  },
  async hset(k, f, v) { if (rest) return rest.hset(k, { [f]: v }); if (TCP_URL) return (await tcp()).hSet(k, f, v); hmap(k).set(f, v); },
  async hgetall(k) { if (rest) return (await rest.hgetall(k)) || {}; if (TCP_URL) return (await tcp()).hGetAll(k); return Object.fromEntries(hmap(k)); },
  async del(...k) { if (rest) return rest.del(...k); if (TCP_URL) return (await tcp()).del(k); k.forEach(x => mem.delete(x)); },
  async hget(k, f) { if (rest) return rest.hget(k, f); if (TCP_URL) return (await tcp()).hGet(k, f) ?? null; return hmap(k).get(f) ?? null; },
  async hkeys(k) { if (rest) return rest.hkeys(k); if (TCP_URL) return (await tcp()).hKeys(k); return [...hmap(k).keys()]; },
  async hdel(k, f) { if (rest) return rest.hdel(k, f); if (TCP_URL) return (await tcp()).hDel(k, f); hmap(k).delete(f); },
  async hsetnx(k, f, v) {
    if (rest) return rest.hsetnx(k, f, v);
    if (TCP_URL) return (await (await tcp()).hSetNX(k, f, v)) ? 1 : 0;
    const m = hmap(k); if (m.has(f)) return 0; m.set(f, v); return 1;
  },
  async incr(k) {
    if (rest || TCP_URL) {
      const c = rest || (await tcp());
      const n = await c.incr(k);
      if (n === 1) await c.expire(k, LOCK_SECONDS);
      return n;
    }
    const n = Number(mem.get(k) || 0) + 1; mem.set(k, n); return n;
  }
};

const LOCK_SECONDS = 15 * 60, MAX_TRIES = 5, MAX_PEOPLE = 60;
const AB = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const mk = n => Array.from(crypto.randomBytes(n), b => AB[b % AB.length]).join('');
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const text = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);
const norm = s => text(s, 60).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const code = s => String(s ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');
const fail = (status, message) => { const e = new Error(message); e.status = status; throw e; };

// Same PIN rules the page shows.
const KEYPAD = ['2580', '0852', '1470', '0741', '3690', '0963', '1379', '9731', '7913', '3197'];
function pinOk(p) {
  if (!/^\d{4}$/.test(p)) return false;
  const d = [...p].map(Number);
  const up = d.every((x, i) => !i || x === (d[i - 1] + 1) % 10);
  const dn = d.every((x, i) => !i || x === (d[i - 1] + 9) % 10);
  return !/^(\d)\1{3}$/.test(p) && !up && !dn && !/^(\d\d)\1$/.test(p) && !/(\d).*\1.*\1/.test(p) && !KEYPAD.includes(p);
}
const hashPin = (pin, salt) => crypto.scryptSync(pin, salt, 32).toString('hex');

const K = { room: r => `room:${r}`, pairs: r => `pairs:${r}`, pins: r => `pins:${r}`, wish: r => `wish:${r}`, tries: (r, p) => `tries:${r}:${p}`, sess: t => `sess:${t}` };
const SESSION_SECONDS = 12 * 60 * 60, WISH_MAX = 300;

async function load(rid) {
  const raw = await db.get(K.room(code(rid)));
  if (!raw) fail(404, 'No room matches that code. Check it with your organizer.');
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}
const save = (rid, room) => db.set(K.room(rid), JSON.stringify(room));
const pub = (room, joined, wishes = {}) => ({ name: room.name, budget: room.budget, date: room.date, people: room.people, drawn: room.drawn, joined, wishes });
async function full(rid, room) { return pub(room, await db.hkeys(K.pins(rid)), await db.hgetall(K.wish(rid))); }
// A login session, valid until the PIN is reset or 12 hours pass.
async function startSession(rid, pid) {
  const token = mk(24), stored = String(await db.hget(K.pins(rid), pid) || '');
  await db.set(K.sess(token), JSON.stringify({ rid, pid, salt: stored.split(':')[0] }), SESSION_SECONDS);
  return token;
}
async function session(rid, token) {
  const raw = token ? await db.get(K.sess(code(token))) : null;
  const s = raw ? JSON.parse(raw) : null;
  const stored = s && s.rid === rid ? String(await db.hget(K.pins(rid), s.pid) || '') : '';
  if (!s || !stored || stored.split(':')[0] !== s.salt) fail(401, 'Please log in again with your PIN.');
  return s.pid;
}
function admin(room, key) { if (!key || sha(key) !== room.admin) fail(403, 'Only the organizer can do that.'); }
function person(room, pid) { const p = room.people.find(x => x.id === pid); if (!p) fail(404, "That name isn't in this room."); return p; }

function cleanPeople(list) {
  if (!Array.isArray(list) || list.length > MAX_PEOPLE) fail(400, `A room fits up to ${MAX_PEOPLE} people.`);
  const seen = new Set();
  return list.map(p => {
    const id = code(p?.id).slice(0, 8), name = text(p?.name, 30);
    if (!id || !name) fail(400, 'Every person needs a name.');
    if (seen.has(norm(name)) || seen.has(id)) fail(400, `${name} is listed twice.`);
    seen.add(norm(name)); seen.add(id);
    return { id, name };
  });
}

function drawPairs(ids) {
  // Nobody draws themselves; with 4+ people, no two people draw each other.
  for (let t = 0; t < 2000; t++) {
    const r = ids.slice();
    for (let i = r.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [r[i], r[j]] = [r[j], r[i]]; }
    const m = {}; let ok = true;
    ids.forEach((id, i) => { m[id] = r[i]; if (r[i] === id) ok = false; });
    if (ok && ids.length > 3 && ids.some(id => m[m[id]] === id)) ok = false;
    if (ok) return m;
  }
  fail(500, 'Could not draw. Try again.');
}

async function pickFor(rid, room, pid) {
  const pairs = JSON.parse((await db.get(K.pairs(rid))) || '{}');
  const to = room.people.find(x => x.id === pairs[pid]);
  if (!to) fail(409, 'Your pick is missing. Ask your organizer to undo and redo the draw.');
  return to.name;
}

async function act(b) {
  const rid = code(b.rid);
  switch (b.action) {
    case 'create': {
      let id; do id = mk(6); while (await db.get(K.room(id)));
      const key = mk(20);
      const room = { name: text(b.name, 40) || 'New room', budget: text(b.budget, 7).replace(/\D/g, ''), date: text(b.date, 10), people: [], drawn: false, created: Date.now(), admin: sha(key) };
      await save(id, room);
      return { rid: id, key, room: pub(room, [], {}) };
    }
    case 'get': {
      const room = await load(rid);
      return { room: await full(rid, room), isAdmin: !!b.key && sha(b.key) === room.admin };
    }
    case 'update': {
      const room = await load(rid); admin(room, b.key);
      if (b.name !== undefined) room.name = text(b.name, 40) || 'Untitled';
      if (b.budget !== undefined) room.budget = text(b.budget, 7).replace(/\D/g, '');
      if (b.date !== undefined) room.date = /^\d{4}-\d{2}-\d{2}$/.test(b.date) ? b.date : '';
      if (b.people !== undefined) {
        if (room.drawn) fail(409, 'Undo the draw before changing names.');
        const next = cleanPeople(b.people), keep = new Set(next.map(p => p.id));
        for (const p of room.people) if (!keep.has(p.id)) { await db.hdel(K.pins(rid), p.id); await db.hdel(K.wish(rid), p.id); await db.del(K.tries(rid, p.id)); }
        room.people = next;
      }
      await save(rid, room);
      return { room: await full(rid, room) };
    }
    case 'draw': {
      const room = await load(rid); admin(room, b.key);
      if (room.drawn) fail(409, 'Names are already drawn.');
      if (room.people.length < 3) fail(400, 'Add at least 3 people to draw.');
      const ids = room.people.map(p => p.id), pairs = drawPairs(ids);
      const fair = ids.every(id => pairs[id] && pairs[id] !== id) && new Set(Object.values(pairs)).size === ids.length;
      if (!fair) fail(500, 'Could not draw. Try again.');
      await db.set(K.pairs(rid), JSON.stringify(pairs));
      room.drawn = true; await save(rid, room);
      return { room: await full(rid, room), fair: { people: ids.length, noSelf: true, oneEach: true, noSwaps: ids.length > 3 } };
    }
    case 'undo': {
      const room = await load(rid); admin(room, b.key);
      await db.del(K.pairs(rid));
      room.drawn = false; await save(rid, room);
      return { room: await full(rid, room) };
    }
    case 'reset': {
      const room = await load(rid); admin(room, b.key); const p = person(room, b.pid);
      await db.hdel(K.pins(rid), p.id); await db.del(K.tries(rid, p.id));
      return { room: await full(rid, room) };
    }
    case 'delete': {
      const room = await load(rid); admin(room, b.key);
      await db.del(K.room(rid), K.pairs(rid), K.pins(rid), K.wish(rid));
      return { ok: true };
    }
    case 'status': {
      const room = await load(rid); const p = person(room, b.pid);
      return { hasPin: !!(await db.hget(K.pins(rid), p.id)) };
    }
    case 'setpin': {
      const room = await load(rid); const p = person(room, b.pid);
      const pin = String(b.pin ?? '');
      if (!pinOk(pin)) fail(400, 'That PIN is too easy to guess. Pick one that passes every rule.');
      const salt = mk(16);
      const won = await db.hsetnx(K.pins(rid), p.id, `${salt}:${hashPin(pin, salt)}`);
      if (!won) fail(409, 'Someone already set a PIN for this name. If it was not you, tell your organizer.');
      return { token: await startSession(rid, p.id) };
    }
    case 'login': {
      const room = await load(rid); const p = person(room, b.pid);
      const tk = K.tries(rid, p.id);
      if (Number((await db.get(tk)) || 0) >= MAX_TRIES) fail(429, 'Too many wrong PINs. Wait 15 minutes, or ask your organizer to reset your PIN.');
      const stored = await db.hget(K.pins(rid), p.id);
      if (!stored) fail(409, 'No PIN yet. Create one first.');
      const [salt, hash] = String(stored).split(':');
      const given = Buffer.from(hashPin(String(b.pin ?? ''), salt), 'hex'), want = Buffer.from(hash, 'hex');
      if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
        const n = await db.incr(tk), left = MAX_TRIES - n;
        fail(401, left > 0 ? `Wrong PIN. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'Too many wrong PINs. Wait 15 minutes, or ask your organizer to reset your PIN.');
      }
      await db.del(tk);
      return { token: await startSession(rid, p.id) };
    }
    case 'me': {
      const room = await load(rid); const pid = await session(rid, b.token); person(room, pid);
      return { pid, to: room.drawn ? await pickFor(rid, room, pid) : null, room: await full(rid, room) };
    }
    case 'wish': {
      const room = await load(rid); const pid = await session(rid, b.token); person(room, pid);
      const t = String(b.text ?? '').replace(/\r/g, '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').split('\n').map(l => l.trim()).filter(Boolean).slice(0, 8).join('\n').slice(0, WISH_MAX);
      if (t) await db.hset(K.wish(rid), pid, t); else await db.hdel(K.wish(rid), pid);
      return { room: await full(rid, room) };
    }
    default: fail(400, 'Unknown action.');
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST.' });
  if (!live && env.VERCEL) return res.status(500).json({ error: 'The database is not connected yet. In Vercel, open Storage, connect a Redis database to this project, then redeploy.' });
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  try {
    res.status(200).json(await act(body || {}));
  } catch (e) {
    if (!e.status) console.error(e);
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Try again.' });
  }
}
