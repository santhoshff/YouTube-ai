/* Builds the real app from environment variables. Used by the files in api/. */
'use strict';
const { createApp } = require('./handler.js');
const { supabaseStore } = require('./store.js');
const { makeApi } = require('../agents/agents.js');
const { getSources } = require('./sources.js');

let cached;
function app() {
  if (cached) return cached;
  const env = process.env;
  let store;
  try {
    store = supabaseStore({ url: env.SUPABASE_URL, anonKey: env.SUPABASE_ANON_KEY, secret: env.APP_SECRET });
  } catch (e) {
    const broken = async () => { throw new Error('Database settings are missing.'); };
    store = { get: broken, put: broken };
  }
  cached = createApp({ env, store, agents: makeApi({ apiKey: env.GEMINI_API_KEY }), getSources });
  return cached;
}
module.exports = { app };
