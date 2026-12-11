const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {createRequire} = require('node:module');
const {join} = require('node:path');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');
const {transformSync} = require('esbuild');
const {default: Stream} = require('xstream');

const requireFromDriver = createRequire(require.resolve('cycle-pusher'));
const Pusher = requireFromDriver('pusher-js');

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

test('encrypted isolation authorizes the scoped channel and rejects client events', (t) => {
  const connect = t.mock.method(Pusher.prototype, 'connect', () => {});
  const {makePusherDriver} = require('cycle-pusher');
  const nacl = createRequire(requireFromDriver.resolve('pusher-js'))(
    'tweetnacl'
  );
  const Stream = requireFromDriver('xstream').default;
  const key = Buffer.alloc(nacl.secretbox.keyLength);
  const authorize = t.mock.fn((_params, callback) => {
    callback(null, {auth: 'test-auth', shared_secret: key.toString('base64')});
  });
  const onSendFailure = t.mock.fn();
  const driver = makePusherDriver(
    'test-app-key',
    {
      cluster: 'eu',
      nacl,
      channelAuthorization: {customHandler: authorize},
    },
    onSendFailure
  );
  const payload$ = Stream.create();
  const source = driver(payload$);
  const received = t.mock.fn();
  source
    .isolateSource(source, 'room1')
    .select('private-encrypted-messages', 'new')
    .addListener({next: received});

  const socket = connect.mock.calls[0].this;
  const channelName = 'private-encrypted-room1.messages';
  const channel = socket.channel(channelName);
  const socketId = '1.2';
  socket.connection.state = 'connected';
  socket.connection.connection = {bind() {}, unbind() {}, close() {}};
  socket.connection.socket_id = socketId;
  const onAuthorized = t.mock.fn((error) => assert.ifError(error));
  channel.authorize(socketId, onAuthorized);
  assert.equal(onAuthorized.mock.callCount(), 1);
  assert.deepEqual(authorize.mock.calls[0].arguments[0], {
    socketId,
    channelName,
  });
  socket.connection.state = 'connected';
  channel.handleEvent({event: 'pusher_internal:subscription_succeeded'});
  assert.equal(channel.subscribed, true);

  const nonce = Buffer.alloc(nacl.secretbox.nonceLength);
  const message = {text: 'hello'};
  const ciphertext = nacl.secretbox(
    Buffer.from(JSON.stringify(message)),
    nonce,
    key
  );
  channel.handleEvent({
    event: 'new',
    data: {
      nonce: nonce.toString('base64'),
      ciphertext: Buffer.from(ciphertext).toString('base64'),
    },
  });
  assert.deepEqual(received.mock.calls[0].arguments, [message]);

  const scopedPayload$ = source.isolateSink(
    Stream.of({
      channelName: 'private-encrypted-messages',
      eventName: 'client-new',
      data: message,
    }),
    'room1'
  );
  scopedPayload$.addListener({
    next: (payload) => payload$.shamefullySendNext(payload),
  });
  assert.equal(onSendFailure.mock.callCount(), 1);
  const [failure] = onSendFailure.mock.calls[0].arguments;
  assert.equal(failure.reason, 'trigger-error');
  assert.deepEqual(failure.payload, {
    channelName,
    eventName: 'client-new',
    data: message,
  });
  assert.match(
    failure.error.message,
    /Client events are not currently supported for encrypted channels/
  );
});
