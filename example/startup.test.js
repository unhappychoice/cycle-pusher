const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {createRequire} = require('node:module');
const {join} = require('node:path');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');
const {transformSync} = require('esbuild');
const {default: Stream} = require('xstream');

const Pusher = createRequire(require.resolve('cycle-pusher'))('pusher-js');

test('the example enters Pusher connection setup with its app key and cluster', (t) => {
  const connect = t.mock.method(Pusher.prototype, 'connect', () => {});
  const source = readFileSync(join(__dirname, 'src/index.ts'), 'utf8')
    .replace('YOUR_APP_KEY', 'test-app-key')
    .replace('YOUR_APP_CLUSTER', 'eu');
  const {code} = transformSync(source, {loader: 'ts', format: 'cjs'});
  const modules = {
    '@cycle/dom': {makeDOMDriver: () => {}},
    '@cycle/run': {
      run: (_main, drivers) => {
        const source = drivers.pusher(Stream.never());
        t.after(() => source.dispose());
      },
    },
  };

  runInNewContext(code, {require: (name) => modules[name] ?? require(name)});

  assert.equal(connect.mock.callCount(), 1);
  const socket = connect.mock.calls[0].this;
  assert.equal(socket.key, 'test-app-key');
  assert.equal(socket.config.cluster, 'eu');
});
