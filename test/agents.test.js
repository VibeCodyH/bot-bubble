const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { run } = require('../src/agents');

test('a reply keeps characters that arrive split between two chunks', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-agents-'));
  const answer = 'Déjà vu 🎉 done';
  // Stands in for the CLI: writes its answer one byte at a time.
  fs.writeFileSync(path.join(dir, 'grok'), `#!${process.execPath}
const out = Buffer.from(${JSON.stringify(JSON.stringify({ text: answer, sessionId: 's1' }))});
let i = 0;
const next = () => { if (i < out.length) process.stdout.write(out.subarray(i, ++i), () => setTimeout(next, 2)); };
next();
`, { mode: 0o755 });
  const { PATH, HOME } = process.env;
  process.env.PATH = `${dir}${path.delimiter}${PATH}`;
  process.env.HOME = dir; // run() looks in ~/.local/bin first
  try {
    const r = await run('grok', { text: 'hi', workDir: dir }).promise;
    assert.deepEqual(r, { text: answer, sessionId: 's1' });
  } finally {
    Object.assign(process.env, { PATH, HOME });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
