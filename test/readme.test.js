const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const {test} = require("node:test");

test("links source-only features to the source build instructions", () => {
    const readme = readFileSync(join(__dirname, "../README.md"), "utf8");
    const sections = new Map(readme.split(/^### /m).slice(1).map(section => {
        const [heading, ...body] = section.split("\n");
        return [heading, body.join("\n")];
    }));
    const buildLink = "[build from source](#build-from-source)";

    assert.match(sections.get("Build from source"), /npm ci\nnpm run build/);
    for (const heading of ["Installation", "Presence channels", "Isolation"]) {
        const section = sections.get(heading);
        assert.ok(section.includes(buildLink), `${heading} should link to the source build`);
        assert.ok(section.includes("`2.0.9`"), `${heading} should identify the npm release`);
    }
});
