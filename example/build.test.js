const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {mkdtempSync, readFileSync, rmSync, symlinkSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');

test('the browser example declares no Node.js entry point', () => {
  assert.equal(require('./package.json').main, undefined);
});

test('the standalone build produces the bundle referenced by the example HTML', (t) => {
  const buildDir = mkdtempSync(join(__dirname, '.build-test-'));
  t.after(() => rmSync(buildDir, {recursive: true, force: true}));
  symlinkSync(join(__dirname, 'src'), join(buildDir, 'src'), 'junction');

  execFileSync(process.execPath, [join(__dirname, 'build.js')], {
    cwd: buildDir,
  });

  const html = readFileSync(join(__dirname, 'index.html'), 'utf8');
  const script = html.match(/<script\s+src="([^"]+)"/);
  assert.ok(script, 'Expected a script source in index.html');
  const bundleUrl = new URL(script[1], 'http://localhost/index.html');
  assert.equal(bundleUrl.origin, 'http://localhost');
  assert.ok(
    readFileSync(join(buildDir, decodeURIComponent(bundleUrl.pathname)))
      .length > 0
  );
});
