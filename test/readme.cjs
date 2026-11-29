const assert = require("node:assert/strict");
const {execFileSync} = require("node:child_process");
const {mkdtempSync, readFileSync, rmSync, writeFileSync} = require("node:fs");
const {join, resolve} = require("node:path");

const root = resolve(__dirname, "..");
const readme = readFileSync(join(root, "README.md"), "utf8");
const snippet = (heading) => {
    const section = readme.split(`### ${heading}\n`)[1];
    const code = section?.split("```typescript\n")[1]?.split("```")[0];
    assert.ok(code, `Missing README TypeScript snippet for ${heading}`);
    return code.trimEnd();
};

const directory = mkdtempSync(join(root, "node_modules", ".readme-test-"));
try {
    writeFileSync(join(directory, "types.ts"), `${snippet("Types")}

import {makePusherDriver as exportedDriver, type PusherSource as ExportedSource} from "cycle-pusher";

type Assert<T extends true> = T;
type Matches<A, B> = [A, B] extends [B, A] ? true : false;
type DriverMatches = Assert<Matches<typeof makePusherDriver, typeof exportedDriver>>;
type SourceMatches = Assert<Matches<PusherSource, ExportedSource>>;
type SourceKeysMatch = Assert<Matches<keyof PusherSource, keyof ExportedSource>>;
`);
    writeFileSync(join(directory, "usage.ts"), snippet("Usage"));
    writeFileSync(join(directory, "tsconfig.json"), JSON.stringify({
        compilerOptions: {
            module: "esnext",
            moduleResolution: "bundler",
            noEmit: true,
            skipLibCheck: true,
            strict: true,
            paths: {"cycle-pusher": ["../.."]}
        },
        files: ["types.ts", "usage.ts"]
    }));
    execFileSync(process.execPath, [
        join(root, "node_modules", "typescript", "bin", "tsc"),
        "-p", directory
    ], {stdio: "inherit"});
} finally {
    rmSync(directory, {recursive: true, force: true});
}
