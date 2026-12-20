/* Where the factory state is kept.
   supabaseStore talks to the two database functions (rw_get, rw_put) with the shared secret.
   The tables themselves are closed to everyone. memoryStore is the same interface for tests.
   put() only succeeds when the caller saw the latest version, so two devices never overwrite each other. */
'use strict';

function supabaseStore(opts) {
  const url = String(opts.url || '').replace(/\/+$/, '');
  const fetchImpl = opts.fetchImpl || fetch;
  if (!url || !opts.anonKey || !opts.secret) throw new Error('Database settings are missing.');

  async function rpc(name, body) {
    let res;
    try {
      res = await fetchImpl(url + '/rest/v1/rpc/' + name, {
        method: 'POST',
        headers: { 'content-type': 'application/json', apikey: opts.anonKey, authorization: 'Bearer ' + opts.anonKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined
      });
    } catch (e) { throw new Error('Could not reach the database.'); }
    if (!res.ok) throw new Error('The database answered with status ' + res.status + '.');
    return res.json();
  }

  return {
    async get() {
      const r = await rpc('rw_get', { p_secret: opts.secret });
      return { state: r.state || {}, version: r.version };
    },
    async put(state, expected) {
      const r = await rpc('rw_put', { p_secret: opts.secret, p_expected: expected, p_state: state });
      return r && r.ok ? { ok: true, version: r.version } : { ok: false };
    }
  };
}

function memoryStore(initial) {
  let state = initial || {};
  let version = 0;
  return {
    async get() { return { state: JSON.parse(JSON.stringify(state)), version }; },
    async put(next, expected) {
      if (expected !== version) return { ok: false };
      state = JSON.parse(JSON.stringify(next));
      version += 1;
      return { ok: true, version };
    }
  };
}

module.exports = { supabaseStore, memoryStore };
