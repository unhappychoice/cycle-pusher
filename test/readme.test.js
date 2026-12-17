const assert = require("node:assert/strict");
const {execFileSync} = require("node:child_process");
const {mkdtempSync, readFileSync, rmSync, writeFileSync} = require("node:fs");
const {join} = require("node:path");
const {test} = require("node:test");
const {runInNewContext} = require("node:vm");
const Pusher = require("pusher-js");
const Stream = require("xstream").default;
const {makePusherDriver} = require("../dist");

const root = join(__dirname, "..");
const readme = readFileSync(join(root, "README.md"), "utf8");

function snippet(heading) {
    const section = readme.split(`${heading}\n`)[1]?.split(/^#{1,6} /m)[0];
    const code = section?.match(/^```typescript\n([\s\S]*?)\n```$/m);
    assert.ok(code, `Missing TypeScript snippet under "${heading}"`);
    return code[1];
}

test("README send failures log the channel and reason for missing and non-string event names", t => {
    t.mock.method(Pusher.prototype, "connect", () => {});
    const report = t.mock.method(console, "error", () => {});
    const driver = runInNewContext(`${snippet("### Send failures")}\ndriver`, {
        makePusherDriver, app_key: "test", config: {cluster: "mt1"}, console
    });
    const sink = Stream.create();
    const source = driver(sink);
    t.after(() => source.dispose());

    const names = [{}, {eventName: Symbol("message")}, {eventName: 42}];
    names.forEach(name => sink.shamefullySendNext({channelName: "private-room", data: {}, ...name}));
    assert.deepEqual(report.mock.calls.map(call => [...call.arguments]), names.map(({eventName}) => [
        "Could not send to private-room: invalid-event-name", eventName
    ]));
});

test("README declarations and usage match the built package", async t => {
    const directory = mkdtempSync(join(root, "node_modules", ".readme-test-"));
    try {
        writeFileSync(join(directory, "documented.ts"), snippet("### Types"));
        writeFileSync(join(directory, "usage.ts"), snippet("#### Usage with the source build"));
        writeFileSync(join(directory, "compare.ts"), `
            import type * as Published from "cycle-pusher";
            import type * as Documented from "./documented";

            type Assert<T extends true> = T;
            type Matches<A, B> = [A, keyof A] extends [B, keyof B]
                ? [B, keyof B] extends [A, keyof A] ? true : false
                : false;

            type PublishedFactory = typeof Published.makePusherDriver;
            type DocumentedFactory = typeof Documented.makePusherDriver;
            type FactoryParameters = Assert<Matches<Parameters<PublishedFactory>, Parameters<DocumentedFactory>>>;
            type FactoryReturn = Assert<Matches<ReturnType<PublishedFactory>, ReturnType<DocumentedFactory>>>;
            type Source = Assert<Matches<Published.PusherSource, Documented.PusherSource>>;
            type Metadata = Assert<Matches<Published.EventWithMetadata, Documented.EventWithMetadata>>;
            type State = Assert<Matches<Published.ConnectionState, Documented.ConnectionState>>;
            type Subscription = Assert<Matches<Published.SubscriptionState, Documented.SubscriptionState>>;
            type Member = Assert<Matches<Published.Member, Documented.Member>>;
            type Input = Assert<Matches<Published.PayloadInput, Documented.PayloadInput>>;
            type Output = Assert<Matches<Published.PayloadOutput, Documented.PayloadOutput>>;
            type Error = Assert<Matches<Published.SendError, Documented.SendError>>;
            type Failure = Assert<Matches<Published.SendFailure, Documented.SendFailure>>;
        `);
        writeFileSync(join(directory, "tsconfig.json"), JSON.stringify({
            compilerOptions: {
                module: "nodenext",
                skipLibCheck: true,
                strict: true,
                paths: {"cycle-pusher": ["../.."]}
            },
            files: ["documented.ts", "usage.ts", "compare.ts"]
        }));
        execFileSync(process.execPath, [
            join(root, "node_modules", "typescript", "bin", "tsc"), "-p", directory
        ], {stdio: "inherit"});
        await t.test("Send readiness follows subscription state and transport resets", () => {
            const button = Object.assign(new EventTarget(), {disabled: true});
            const subscription$ = Stream.createWithMemory().startWith({status: "joining"});
            const resets$ = Stream.create();
            const payloads = [];
            const pusher = {
                selectChannelResets: () => resets$,
                selectSubscriptionState: () => subscription$,
                select: () => Stream.never()
            };
            const modules = {
                "@cycle/run": {
                    run: main => main({pusher}).pusher.addListener({next: payload => payloads.push(payload)})
                },
                "cycle-pusher": {makePusherDriver: () => {}}
            };
            runInNewContext(readFileSync(join(directory, "usage.js"), "utf8"), {
                document: {querySelector: () => button},
                exports: {},
                require: name => modules[name] ?? require(name)
            });
            const click = () => button.dispatchEvent(new Event("click"));
            const payload = {channelName: "private-channel1", eventName: "client-event1", data: {key: "value"}};

            assert.equal(button.disabled, true);
            click();
            assert.equal(payloads.length, 0);

            subscription$.shamefullySendNext({status: "ready"});
            assert.equal(button.disabled, false);
            click();
            assert.deepEqual(structuredClone(payloads), [payload]);

            resets$.shamefullySendNext(undefined);
            assert.equal(button.disabled, true);
            click();
            assert.equal(payloads.length, 1);

            subscription$.shamefullySendNext({status: "joining"});
            assert.equal(button.disabled, true);

            subscription$.shamefullySendNext({status: "ready"});
            assert.equal(button.disabled, false);
            click();
            assert.deepEqual(structuredClone(payloads), [payload, payload]);
        });
    } finally {
        rmSync(directory, {recursive: true, force: true});
    }
});
