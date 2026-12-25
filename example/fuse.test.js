const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');
const bundleOptions = require('./bundle-options');

const script = readFileSync(join(__dirname, 'fuse.js'), 'utf8');

test('documents the default example server URL in the README', () => {
  const readme = readFileSync(join(__dirname, '../README.md'), 'utf8');
  assert.ok(
    readme.includes('Open `http://127.0.0.1:4444` to view the example.')
  );
});

async function startServer(t, args, serve) {
  const watch = t.mock.fn();
  const context = t.mock.fn(() => ({watch, serve}));
  const log = t.mock.fn();
  const error = t.mock.fn();
  const exit = t.mock.fn();
  await runInNewContext(script, {
    require: (name) => (name === 'esbuild' ? {context} : require(name)),
    process: {argv: ['node', 'fuse.js', ...args], exit},
    console: {log, error},
  });
  assert.deepEqual(
    context.mock.calls.map((call) => call.arguments[0]),
    [bundleOptions]
  );
  assert.equal(watch.mock.callCount(), 1);
  return {log, error, exit};
}

for (const {args, requested, assigned} of [
  {args: [], requested: 4444, assigned: 4444},
  {args: ['0'], requested: 0, assigned: 51234},
]) {
  test(`requests IPv4 loopback on port ${requested} and prints the assigned URL`, async (t) => {
    const serve = t.mock.fn(() => ({port: assigned}));
    const {log, exit} = await startServer(t, args, serve);
    assert.equal(serve.mock.callCount(), 1);
    const [options] = serve.mock.calls[0].arguments;
    assert.deepEqual(
      {...options},
      {
        servedir: '.',
        host: '127.0.0.1',
        port: requested,
        fallback: 'index.html',
      }
    );
    assert.equal(
      log.mock.calls.at(-1).arguments[0],
      `Dev server running at http://127.0.0.1:${assigned}`
    );
    assert.equal(exit.mock.callCount(), 0);
  });
}

test('reports a server startup failure and exits with status 1', async (t) => {
  const failure = new Error('Port already in use');
  const {error, exit} = await startServer(t, [], () => Promise.reject(failure));
  assert.deepEqual(
    error.mock.calls.map((call) => call.arguments[0]),
    [failure]
  );
  assert.deepEqual(
    exit.mock.calls.map((call) => call.arguments[0]),
    [1]
  );
});
