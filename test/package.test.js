const assert = require("node:assert/strict");
const {execFileSync} = require("node:child_process");
const {cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} = require("node:fs");
const {dirname, join, posix, resolve} = require("node:path");
const {test} = require("node:test");
const {dependencies, devDependencies, main, name, peerDependencies, types} = require("../package.json");

const root = resolve(__dirname, "..");

function runNode(cwd, ...args) {
    return execFileSync(process.execPath, args, {cwd, encoding: "utf8"});
}

function runNpm(cwd, ...args) {
    const npm = process.env.npm_execpath;
    return npm ? runNode(cwd, npm, ...args) : execFileSync("npm", args, {cwd, encoding: "utf8"});
}

function createPackageFixture(directory) {
    mkdirSync(directory);
    ["package.json", ".npmignore", "tsconfig.json", "src"].forEach(file => {
        cpSync(join(root, file), join(directory, file), {recursive: true});
    });
    symlinkSync(join(root, "node_modules"), join(directory, "node_modules"), "junction");
}

function unpackConsumerPackage(consumer, filename) {
    const modules = join(consumer, "node_modules");
    const installed = join(modules, name);
    mkdirSync(installed, {recursive: true});
    execFileSync("tar", ["-xzf", join(consumer, filename), "--strip-components=1", "-C", installed]);

    Object.keys({...dependencies, ...peerDependencies}).forEach(dependency => {
        const link = join(modules, dependency);
        mkdirSync(dirname(link), {recursive: true});
        symlinkSync(join(root, "node_modules", dependency), link, "junction");
    });
}

test("declares tweetnacl only as a development dependency for encrypted-channel tests", () => {
    assert.ok(devDependencies.tweetnacl);
    assert.equal(dependencies.tweetnacl, undefined);
    assert.equal(peerDependencies.tweetnacl, undefined);
});

test("packs both entry points and exposes them to a consumer", (t) => {
    const workspace = mkdtempSync(join(__dirname, "pack-"));
    t.after(() => rmSync(workspace, {recursive: true, force: true}));
    const library = join(workspace, "library");
    const consumer = join(workspace, "consumer");
    createPackageFixture(library);
    mkdirSync(consumer);

    const [tarball] = JSON.parse(runNpm(library, "pack", "--offline", "--json", "--pack-destination", consumer));
    const paths = tarball.files.map(file => file.path);
    assert.ok(paths.includes(main), `Missing ${main} in the tarball`);
    assert.ok(paths.includes(types), `Missing ${types} in the tarball`);

    writeFileSync(join(consumer, "package.json"), JSON.stringify({private: true}));
    unpackConsumerPackage(consumer, tarball.filename);
    runNode(consumer, "-e", `require('node:assert/strict').equal(typeof require('${name}').makePusherDriver, 'function')`);

    writeFileSync(join(consumer, "index.ts"), `
        import { makePusherDriver, type EventWithMetadata, type PayloadInput, type PusherSource } from "${name}";
        const driver = makePusherDriver("test-key", {cluster: "test"});
        const payload: PayloadInput = {channelName: "chat", eventName: "message", data: {}};
        void [driver, payload];

        const event: EventWithMetadata = {data: {}, metadata: {}};
        // @ts-expect-error An omitted user ID differs from an explicit undefined.
        event.metadata.user_id = undefined;

        declare const source: PusherSource;
        source.selectMembers("presence-chat").map(members => {
            // @ts-expect-error A presence roster can be empty.
            return members[0].id;
        });
    `);
    const manifest = require.resolve("typescript/package.json");
    const tsc = join(dirname(manifest), require(manifest).bin.tsc);
    writeFileSync(join(consumer, "tsconfig.json"), JSON.stringify({
        compilerOptions: {
            noEmit: true,
            strict: true,
            exactOptionalPropertyTypes: true,
            noUncheckedIndexedAccess: true,
            module: "node16"
        },
        files: ["index.ts"]
    }));
    runNode(consumer, tsc, "--project", "tsconfig.json");
});

test("relative links in packaged Markdown resolve within the tarball", () => {
    const [tarball] = JSON.parse(runNpm(root, "pack", "--offline", "--dry-run", "--ignore-scripts", "--json"));
    const paths = new Set(tarball.files.map(file => file.path));
    assert.deepEqual([...paths].filter(path => /^(example|test)\//.test(path)), []);

    [...paths].filter(path => path.endsWith(".md")).forEach(path => {
        const markdown = readFileSync(join(root, path), "utf8");
        for (const [, target] of markdown.matchAll(/\]\((\.{1,2}\/[^)#]+)(?:#[^)]*)?\)/g)) {
            assert.ok(paths.has(posix.join(posix.dirname(path), target)), `${path} links to missing ${target}`);
        }
    });
});
