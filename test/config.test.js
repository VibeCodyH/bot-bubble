const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-config-'));
process.env.XDG_CONFIG_HOME = dir;
process.env.XDG_DATA_HOME = dir;
const { loadConfig, saveConfig, configPath } = require('../src/config');
const presets = require('../src/presets');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('a config file with a typo is kept, not replaced by the defaults', () => {
  const mine = '{ "providers": [ { "id": "mine", "label": "My bot", "type": "web", "url": "https://example.com" }, ] }';
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, mine);
  const { config, brokenCopy, error } = loadConfig();
  assert.ok(error);
  saveConfig(config); // any change in Settings
  assert.equal(fs.readFileSync(brokenCopy, 'utf8'), mine);
});

test('every ready-made preset survives being saved', () => {
  const ready = presets.filter((p) => !p.custom);
  const saved = saveConfig({ providers: ready.map((p, i) => ({ ...p, id: `p${i}` })) }).providers;
  assert.equal(saved.length, ready.length);
  // Google refuses sign-in inside an embedded browser.
  const google = saved.filter((p) => p.url?.includes('google.com'));
  assert.deepEqual(google.map((p) => [p.label, p.url, p.browser]), [
    ['Gemini Agent', 'https://gemini.google.com/agent', true],
    ['Gemini', 'https://gemini.google.com', true],
  ]);
});

test('a config that can be neither read nor backed up still starts the app', () => {
  fs.rmSync(configPath, { force: true });
  fs.mkdirSync(configPath); // unreadable, and copying it fails too
  const { config, brokenCopy, error } = loadConfig();
  assert.ok(config.providers.length);
  assert.equal(brokenCopy, null);
  assert.ok(error);
  fs.rmdirSync(configPath);
});
