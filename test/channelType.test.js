const assert = require("node:assert/strict");
const {test} = require("node:test");
const {isEncryptedChannel, isPresenceChannel, isPublicChannel, reservedPrefixOf} = require("../dist/channelType");

[
    ["", "public"],
    ["cache-", "public"],
    ["private-", "private"],
    ["private-cache-", "private"],
    ["presence-", "presence"],
    ["presence-cache-", "presence"],
    ["private-encrypted-", "encrypted"],
    ["private-encrypted-cache-", "encrypted"]
].forEach(([prefix, type]) => {
    const channelName = `${prefix}room`;
    test(`classifies ${channelName} as ${type} and preserves its isolation prefix`, () => {
        assert.equal(reservedPrefixOf(channelName), prefix);
        assert.equal(isPublicChannel(channelName), type === "public");
        assert.equal(isPresenceChannel(channelName), type === "presence");
        assert.equal(isEncryptedChannel(channelName), type === "encrypted");
    });
});
