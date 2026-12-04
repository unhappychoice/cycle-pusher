const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {readFileSync} = require('node:fs');
const {networkInterfaces} = require('node:os');
const {join} = require('node:path');
const {createInterface} = require('node:readline');
const {test} = require('node:test');

test('documents the default example server URL in the README', () => {
  const readme = readFileSync(join(__dirname, '../README.md'), 'utf8');
  assert.ok(
    readme.includes('Open `http://127.0.0.1:4444` to view the example.')
  );
});

test(
  'serves the example and bundle only on IPv4 loopback',
  {timeout: 10000},
  async (t) => {
    const server = spawn(process.execPath, ['fuse.js', '0'], {
      cwd: __dirname,
      stdio: ['ignore', 'pipe', 'inherit'],
      signal: t.signal,
    });
    t.after(() => server.kill());
    server.on('error', (error) => {
      if (error.name !== 'AbortError') server.stdout.destroy(error);
    });

    const output = createInterface({input: server.stdout});
    let startup;
    for await (const line of output) {
      if (!line.startsWith('Dev server running at ')) continue;
      startup = line;
      break;
    }
    const match =
      /^Dev server running at http:\/\/127\.0\.0\.1:([1-9]\d*)$/.exec(
        startup ?? ''
      );
    assert.ok(match, `Unexpected server startup output: ${startup}`);
    const [, port] = match;
    const url = `http://127.0.0.1:${port}`;

    const page = await fetch(url, {signal: t.signal});
    assert.equal(page.status, 200);
    assert.match(
      await page.text(),
      /<script src="\.\/dist\/app\.js"><\/script>/
    );

    const bundle = await fetch(`${url}/dist/app.js`, {signal: t.signal});
    assert.equal(bundle.status, 200);
    assert.match(bundle.headers.get('content-type'), /javascript/);
    assert.ok((await bundle.arrayBuffer()).byteLength > 0);

    const externalIPv4 = Object.values(networkInterfaces())
      .flat()
      .filter(({family, internal}) => family === 'IPv4' && !internal);
    await Promise.all(
      externalIPv4.map(({address}) =>
        assert.rejects(
          fetch(`http://${address}:${port}`, {signal: t.signal}),
          (error) => error.cause?.code === 'ECONNREFUSED'
        )
      )
    );
  }
);
