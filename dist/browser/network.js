import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
const blocked = new BlockList();
for (const [ip, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]])
    blocked.addSubnet(ip, bits, "ipv4");
for (const [ip, bits] of [["::", 96], ["::1", 128], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["2001:db8::", 32], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]])
    blocked.addSubnet(ip, bits, "ipv6");
export function isPrivateAddress(address) {
    if (address.startsWith("::ffff:")) {
        const suffix = address.slice(7);
        if (isIP(suffix) === 4)
            return blocked.check(suffix, "ipv4");
    }
    return blocked.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");
}
export async function allowedBrowserUrl(value, webSocket = false) {
    try {
        const url = new URL(value);
        if (!(webSocket ? ["ws:", "wss:"] : ["http:", "https:"]).includes(url.protocol) || url.username || url.password)
            return false;
        if (process.env.NODE_ENV !== "production" && process.env.BROWSER_ALLOW_PRIVATE_NETWORK === "true")
            return true;
        const hostname = url.hostname.replace(/^\[|\]$/g, "");
        const addresses = isIP(hostname) ? [{ address: hostname }] : await lookup(hostname, { all: true });
        return addresses.length > 0 && addresses.every(({ address }) => !isPrivateAddress(address));
    }
    catch {
        return false;
    }
}
