// St. Nick Picks: the one API route.
// Everything secret (who got whom) stays on this server. Each name locks to the
// first phone that opens it: that phone gets a private key, and only that key
// can ask for that one person's pick. Nobody else, the organizer included,
// can see it.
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
// With automaticDeserialization off (so wish text like "123" stays text), Upstash returns HGETALL
// as a flat list [field, value, field, value, ...] instead of an object. Always hand back an object.
const asMap = r => {
  if (!r) return {};
  if (!Array.isArray(r)) return { ...r };
  const pairs = [];
  for (let i = 0; i + 1 < r.length; i += 2) pairs.push([String(r[i]), r[i + 1]]);
  return Object.fromEntries(pairs);
};
const db = {
  async get(k) { if (rest) return rest.get(k); if (TCP_URL) return (await tcp()).get(k); return mem.get(k) ?? null; },
  async set(k, v, ex) {
    if (rest) return ex ? rest.set(k, v, { ex }) : rest.set(k, v);
    if (TCP_URL) return ex ? (await tcp()).set(k, v, { EX: ex }) : (await tcp()).set(k, v);
    mem.set(k, v);
  },
  async hset(k, f, v) { if (rest) return rest.hset(k, { [f]: v }); if (TCP_URL) return (await tcp()).hSet(k, f, v); hmap(k).set(f, v); },
  async hgetall(k) { if (rest) return asMap(await rest.hgetall(k)); if (TCP_URL) return asMap(await (await tcp()).hGetAll(k)); return Object.fromEntries(hmap(k)); },
  async del(...k) { if (rest) return rest.del(...k); if (TCP_URL) return (await tcp()).del(k); k.forEach(x => mem.delete(x)); },
  async hget(k, f) { if (rest) return rest.hget(k, f); if (TCP_URL) return (await tcp()).hGet(k, f) ?? null; return hmap(k).get(f) ?? null; },
  async hkeys(k) { if (rest) return rest.hkeys(k); if (TCP_URL) return (await tcp()).hKeys(k); return [...hmap(k).keys()]; },
  async hdel(k, f) { if (rest) return rest.hdel(k, f); if (TCP_URL) return (await tcp()).hDel(k, f); hmap(k).delete(f); },
  async setnx(k, v) {
    if (rest) return (await rest.set(k, v, { nx: true })) ? 1 : 0;
    if (TCP_URL) return (await (await tcp()).set(k, v, { NX: true })) ? 1 : 0;
    if (mem.has(k)) return 0; mem.set(k, v); return 1;
  },
  async hsetnx(k, f, v) {
    if (rest) return rest.hsetnx(k, f, v);
    if (TCP_URL) return (await (await tcp()).hSetNX(k, f, v)) ? 1 : 0;
    const m = hmap(k); if (m.has(f)) return 0; m.set(f, v); return 1;
  },
  async hincr(k, f) { if (rest) return rest.hincrby(k, f, 1); if (TCP_URL) return (await tcp()).hIncrBy(k, f, 1); const m = hmap(k); const n = Number(m.get(f) || 0) + 1; m.set(f, String(n)); return n; }
};

const MAX_PEOPLE = 60, WISH_MAX = 300;
const AB = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const mk = n => Array.from(crypto.randomBytes(n), b => AB[b % AB.length]).join('');
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const text = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);
const norm = s => text(s, 60).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const code = s => String(s ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');
const fail = (status, message, extra) => { const e = new Error(message); e.status = status; e.extra = extra; throw e; };
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// dev: which phone holds each name (a hash of its key, and when it was linked).
// unl: how many times the organizer unlocked a name, shown to that person.
// seen: who has drawn their own name (in rooms where everyone draws their own).
// conf: who has tapped "My pick looks right" after the draw.
// pins: only from the old PIN version, removed with the room.
const K = { room: r => `room:${r}`, pairs: r => `pairs:${r}`, dev: r => `dev:${r}`, unl: r => `unl:${r}`, wish: r => `wish:${r}`, conf: r => `conf:${r}`, seen: r => `seen:${r}`, redo: r => `redo:${r}`, pins: r => `pins:${r}` };

async function load(rid) {
  const raw = await db.get(K.room(code(rid)));
  if (!raw) fail(404, 'No room matches that code. Check it with your organizer.');
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}
const save = (rid, room) => db.set(K.room(rid), JSON.stringify(room));
const pub = (room, joined, wishes = {}) => ({ name: room.name, budget: room.budget, date: room.date, people: room.people, drawn: room.drawn, draft: !!room.draft, mode: selfDraw(room) ? 'self' : 'org', joined, wishes });
// New rooms: everyone draws their own name. 'org': the organizer draws for everyone.
// Who draws: 'self' (everyone draws their own name) or 'org' (the organizer draws for everyone).
// Older rooms have no mode: they keep the organizer draw if they were already drawn.
const selfDraw = room => room.mode ? room.mode === 'self' : !room.drawn;
const pairsOf = async rid => JSON.parse((await db.get(K.pairs(rid))) || '{}');
// Recheck the saved draw every time a room is opened. Only yes/no answers leave the server, never the pairs.
function check(room, pairs) {
  const ids = room.people.map(p => p.id), got = {};
  for (const id of ids) if (pairs[id]) got[pairs[id]] = (got[pairs[id]] || 0) + 1;
  return {
    people: ids.length,
    everyoneHasPick: ids.every(id => ids.includes(pairs[id])),
    noSelf: ids.every(id => pairs[id] !== id),
    oneEach: ids.every(id => got[id] === 1),
    noSwaps: ids.length < 4 || ids.every(id => pairs[pairs[id]] !== id)
  };
}
async function full(rid, room, isAdmin = false) {
  const out = pub(room, await db.hkeys(K.dev(rid)), await db.hgetall(K.wish(rid)));
  if (room.drawn) {
    out.check = check(room, await pairsOf(rid)); out.confirmed = await db.hkeys(K.conf(rid)); out.drawnBy = await db.hkeys(K.seen(rid));
    // How many picks the organizer redrew. Everyone sees the total; only the organizer sees whose.
    const redo = await db.hgetall(K.redo(rid));
    out.redrawn = Object.values(redo).reduce((a, v) => a + (Number(v) || 0), 0);
    if (isAdmin) out.redoBy = Object.fromEntries(Object.entries(redo).map(([k, v]) => [k, Number(v) || 0]));
  }
  return out;
}
const isOpen = room => { if (room.draft) fail(423, "This room isn't open yet. Your organizer is still setting it up."); };
// Check that this phone's key is the one linked to this name.
async function holder(rid, room, pid, token) {
  const p = person(room, pid), raw = await db.hget(K.dev(rid), p.id);
  const d = raw ? JSON.parse(raw) : null;
  if (!d || !token || !same(d.h, sha(code(token)))) fail(401, 'This phone is no longer linked to your name. Type your name again to link it.');
  return { p, at: d.t };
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

// Make the whole secret draw once. If two people tap Draw at the same moment, only one draw is kept.
async function makePairs(rid, room) {
  const ids = room.people.map(p => p.id), pairs = drawPairs(ids);
  const fair = ids.every(id => pairs[id] && pairs[id] !== id) && new Set(Object.values(pairs)).size === ids.length;
  if (!fair) fail(500, 'Could not draw. Try again.');
  await db.setnx(K.pairs(rid), JSON.stringify(pairs));
  if (!room.drawn) { room.drawn = true; await save(rid, room); }
}
async function pickFor(rid, room, pid) {
  const pairs = await pairsOf(rid);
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
      const room = { name: text(b.name, 40) || 'New room', budget: text(b.budget, 7).replace(/\D/g, ''), date: text(b.date, 10), people: [], drawn: false, draft: true, mode: 'self', created: Date.now(), admin: sha(key) };
      await save(id, room);
      return { rid: id, key, room: pub(room, [], {}) };
    }
    case 'get': {
      const room = await load(rid), isAdmin = !!b.key && sha(b.key) === room.admin;
      if (!isAdmin) isOpen(room);
      return { room: await full(rid, room, isAdmin), isAdmin };
    }
    case 'update': {
      const room = await load(rid); admin(room, b.key);
      // Someone may have just drawn while the organizer was editing.
      if (!room.drawn && await db.get(K.pairs(rid))) room.drawn = true;
      if (b.name !== undefined) room.name = text(b.name, 40) || 'Untitled';
      if (b.budget !== undefined) room.budget = text(b.budget, 7).replace(/\D/g, '');
      if (b.date !== undefined) room.date = /^\d{4}-\d{2}-\d{2}$/.test(b.date) ? b.date : '';
      if (b.people !== undefined) {
        if (room.drawn) fail(409, selfDraw(room) ? 'People have started drawing, so the names are locked. Undo the draw to change them.' : 'Undo the draw before changing names.');
        const next = cleanPeople(b.people), keep = new Set(next.map(p => p.id));
        for (const p of room.people) if (!keep.has(p.id)) { await db.hdel(K.dev(rid), p.id); await db.hdel(K.wish(rid), p.id); await db.hdel(K.unl(rid), p.id); await db.hdel(K.conf(rid), p.id); await db.hdel(K.seen(rid), p.id); }
        room.people = next;
      }
      if (b.mode !== undefined) {
        if (room.drawn) fail(409, 'Undo the draw before changing who draws.');
        room.mode = b.mode === 'org' ? 'org' : 'self';
      }
      if (b.draft !== undefined) {
        if (b.draft && room.drawn) fail(409, 'Undo the draw before moving the room back to draft.');
        if (!b.draft && room.people.length < 3) fail(400, 'Add at least 3 names before you publish.');
        room.draft = !!b.draft;
      }
      await save(rid, room);
      return { room: await full(rid, room, true) };
    }
    case 'draw': {
      const room = await load(rid); admin(room, b.key);
      if (room.draft) fail(409, 'Publish the room before you draw.');
      if (room.drawn) fail(409, 'Names are already drawn.');
      if (room.people.length < 3) fail(400, 'Add at least 3 people to draw.');
      if (!room.mode) room.mode = 'org';
      await makePairs(rid, room);
      return { room: await full(rid, room, true) };
    }
    case 'undo': {
      const room = await load(rid); admin(room, b.key);
      await db.del(K.pairs(rid), K.conf(rid), K.seen(rid), K.redo(rid));
      room.mode = selfDraw(room) ? 'self' : 'org'; room.drawn = false; await save(rid, room);
      return { room: await full(rid, room, true) };
    }
    case 'redo': {
      // Give one person a new random pick. Every name is taken exactly once, so their new person
      // comes from someone who hasn't opened their pick yet, and that someone gets the old person.
      // Nobody who already knows their person is affected, and the organizer still sees no pairs.
      const room = await load(rid); admin(room, b.key); const p = person(room, b.pid);
      if (!room.drawn) fail(409, 'Draw names first.');
      const pairs = await pairsOf(rid), ids = room.people.map(x => x.id);
      const opened = new Set([...(await db.hkeys(K.seen(rid))), ...(await db.hkeys(K.conf(rid)))]);
      const pool = ids.filter(id => id !== p.id && !opened.has(id));
      for (let i = pool.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [pool[i], pool[j]] = [pool[j], pool[i]]; }
      const swapOk = d => {
        const m = { ...pairs, [p.id]: pairs[d], [d]: pairs[p.id] };
        if (m[p.id] === p.id || m[d] === d) return null;
        if (ids.length > 3 && (m[m[p.id]] === p.id || m[m[d]] === d)) return null;
        return m;
      };
      let next = null;
      for (const d of pool) if ((next = swapOk(d))) break;
      if (!next) fail(409, pool.length
        ? `There's no safe way to give ${p.name} a new pick right now. To start over, use Undo draw. Everyone would draw again.`
        : `Everyone else has already ${selfDraw(room) ? 'drawn' : 'opened'} their pick, so a new pick for ${p.name} would change someone else's too. To start over, use Undo draw. Everyone would draw again.`);
      const fair = ids.every(id => next[id] && next[id] !== id) && new Set(Object.values(next)).size === ids.length;
      if (!fair) fail(500, 'Could not change the pick. Try again.');
      await db.set(K.pairs(rid), JSON.stringify(next));
      // They see their new person fresh: draw again (or open a new gift), and confirm again.
      await db.hdel(K.seen(rid), p.id); await db.hdel(K.conf(rid), p.id); await db.hincr(K.redo(rid), p.id);
      return { room: await full(rid, room, true) };
    }
    case 'reset': {
      // Unlock a name so its owner can link a new phone. The owner sees how many times this happened.
      const room = await load(rid); admin(room, b.key); const p = person(room, b.pid);
      if (await db.hget(K.dev(rid), p.id)) { await db.hdel(K.dev(rid), p.id); await db.hincr(K.unl(rid), p.id); }
      return { room: await full(rid, room, true) };
    }
    case 'delete': {
      const room = await load(rid); admin(room, b.key);
      await db.del(K.room(rid), K.pairs(rid), K.dev(rid), K.unl(rid), K.wish(rid), K.conf(rid), K.seen(rid), K.redo(rid), K.pins(rid));
      return { ok: true };
    }
    case 'claim': {
      // First phone to open a name keeps it.
      const room = await load(rid); isOpen(room); const p = person(room, b.pid);
      const token = mk(24);
      const won = await db.hsetnx(K.dev(rid), p.id, JSON.stringify({ h: sha(token), t: Date.now() }));
      if (!won) {
        const d = JSON.parse((await db.hget(K.dev(rid), p.id)) || '{}');
        fail(409, `${p.name} is already open on another phone. If that wasn't you, ask your organizer to unlock your name.`, { at: d.t || 0 });
      }
      return { token };
    }
    case 'me': {
      const room = await load(rid); isOpen(room); const { p, at } = await holder(rid, room, b.pid, b.token);
      // gifts: how many people drew this person. It must be exactly 1.
      const gifts = room.drawn ? Object.values(await pairsOf(rid)).filter(x => x === p.id).length : null;
      // A pick is sent only after that person draws it (everyone draws) or opens their gift (organizer draws),
      // so the server knows who has seen theirs.
      const opened = room.drawn && !!(await db.hget(K.seen(rid), p.id));
      const drew = room.drawn && (!selfDraw(room) || opened);
      return { pid: p.id, at, unlocks: Number((await db.hget(K.unl(rid), p.id)) || 0), redos: Number((await db.hget(K.redo(rid), p.id)) || 0), drew, to: opened ? await pickFor(rid, room, p.id) : null, gifts, room: await full(rid, room) };
    }
    case 'drawme': {
      // Draw your own name. The first person to draw makes the whole secret draw, so every
      // name is taken exactly once, nobody gets themselves, and the last person is never stuck.
      const room = await load(rid); isOpen(room); const { p } = await holder(rid, room, b.pid, b.token);
      // Organizer draws: this opens the gift once the names are drawn.
      if (!selfDraw(room) && !room.drawn) fail(409, "Your organizer hasn't drawn names yet. Check back soon.");
      if (room.people.length < 3) fail(400, 'This room needs at least 3 names before anyone can draw.');
      if (!room.drawn) { room.mode = 'self'; await makePairs(rid, room); }
      await db.hsetnx(K.seen(rid), p.id, String(Date.now()));
      const gifts = Object.values(await pairsOf(rid)).filter(x => x === p.id).length;
      return { drew: true, to: await pickFor(rid, room, p.id), gifts, room: await full(rid, room) };
    }
    case 'confirm': {
      const room = await load(rid); isOpen(room); const { p } = await holder(rid, room, b.pid, b.token);
      if (!room.drawn) fail(409, 'Wait for the draw first.');
      await db.hset(K.conf(rid), p.id, String(Date.now()));
      return { room: await full(rid, room) };
    }
    case 'wish': {
      const room = await load(rid); isOpen(room); const { p } = await holder(rid, room, b.pid, b.token);
      const t = String(b.text ?? '').replace(/\r/g, '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').split('\n').map(l => l.trim()).filter(Boolean).slice(0, 8).join('\n').slice(0, WISH_MAX);
      if (t) await db.hset(K.wish(rid), p.id, t); else await db.hdel(K.wish(rid), p.id);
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
    res.status(e.status || 500).json(Object.assign({ error: e.status ? e.message : 'Something went wrong. Try again.' }, e.status ? e.extra : null));
  }
}
