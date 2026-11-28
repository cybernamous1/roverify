// Per-isolate memory cache + rate limiter (no KV/DO/D1 needed). Best effort: each Worker isolate has its own copy.
const store = new Map();
const inflight = new Map();
const MAX_ENTRIES = 1000;

function prune() {
  const now = Date.now();
  for (const [key, entry] of store) if (entry.exp <= now) store.delete(key);
  while (store.size >= MAX_ENTRIES) store.delete(store.keys().next().value);
}

// Returns the cached value or runs fn once (concurrent callers share the promise). Rejections are never cached.
export function memo(key, ttlMs, fn) {
  const hit = store.get(key);
  if (hit && hit.exp > Date.now()) return Promise.resolve(hit.value);
  if (inflight.has(key)) return inflight.get(key);
  const promise = (async () => {
    try {
      const value = await fn();
      if (store.size >= MAX_ENTRIES) prune();
      store.set(key, { value, exp: Date.now() + ttlMs });
      return value;
    } finally { inflight.delete(key); }
  })();
  inflight.set(key, promise);
  return promise;
}
export const forget = key => { store.delete(key); };

const windows = new Map();
// Fixed-window limiter. Returns seconds to wait (0 = allowed).
export function rateLimit(key, max, windowMs) {
  const now = Date.now();
  if (windows.size > 5000) for (const [k, w] of windows) if (w.reset <= now) windows.delete(k);
  let w = windows.get(key);
  if (!w || w.reset <= now) { w = { n: 0, reset: now + windowMs }; windows.set(key, w); }
  if (w.n >= max) return Math.max(1, Math.ceil((w.reset - now) / 1000));
  w.n++;
  return 0;
}
