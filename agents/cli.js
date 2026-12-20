#!/usr/bin/env node
/* Try an agent from the terminal, with the real Gemini service.
 *
 *   GEMINI_API_KEY=your-key node cli.js research input.json
 *   GEMINI_API_KEY=your-key node cli.js script   input.json
 *   GEMINI_API_KEY=your-key node cli.js title    input.json
 *
 * input.json for research: {"niche":"...","covered":[],"sources":[{"url":"https://...","title":"...","publishedAt":"2026-12-20T09:00:00Z"}]}
 * input.json for script:   {"topic":"...","sourceText":"...","examples":[]}
 * input.json for title:    {"topic":"...","script":"..."}
 */
'use strict';
const fs = require('fs');
const { makeApi } = require('./agents.js');

(async () => {
  const [name, file] = process.argv.slice(2);
  if (!['research', 'script', 'title'].includes(name) || !file) {
    console.error('Usage: GEMINI_API_KEY=... node cli.js <research|script|title> input.json');
    process.exit(2);
  }
  if (!process.env.GEMINI_API_KEY) {
    console.error('Set GEMINI_API_KEY first. The key is read from the environment and never saved.');
    process.exit(2);
  }
  const input = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (input.now) input.now = new Date(input.now);
  try {
    const result = await makeApi({})[name](input);
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
})();
