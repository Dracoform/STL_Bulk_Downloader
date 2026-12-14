const { lookup } = require("node:dns");
const { BlockList } = require("node:net");

const blockedV4 = new BlockList();
for (const [prefix, bits] of [
    ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
    ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
    ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
    ["203.0.113.0", 24], ["224.0.0.0", 3]
]) {
    blockedV4.addSubnet(prefix, bits);
}
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const blockedV6 = new BlockList();
for (const [prefix, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]]) {
    blockedV6.addSubnet(prefix, bits, "ipv6");
}

function isPublic({ address, family }) {
    if (family === 4) {
        return !blockedV4.check(address);
    }
    return family === 6 && globalV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6");
}

function publicLookup(hostname, options, callback, resolve = lookup) {
    resolve(hostname, { ...options, all: true }, (error, records) => {
        if (error) {
            callback(error);
            return;
        }
        if (!records.length || !records.every(isPublic)) {
            const blocked = new Error("MMF request resolved to a non-public destination.");
            blocked.code = "MMF_PRIVATE_NETWORK";
            callback(blocked);
            return;
        }
        // Supply the checked addresses directly to the socket. Do not look up the hostname again.
        if (options.all) {
            callback(null, records);
        } else {
            callback(null, records[0].address, records[0].family);
        }
    });
}

module.exports = { publicLookup };
