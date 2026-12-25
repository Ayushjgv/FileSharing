const net = require('net');
const tls = require('tls');

function ipv4ToNumber(address) {
    return address.split('.').reduce((value, octet) => ((value << 8) | Number(octet)) >>> 0, 0);
}

function numberToIpv4(value) {
    return [24, 16, 8, 0].map(shift => (value >>> shift) & 255).join('.');
}

function isPrivateIpv4(address) {
    const [first, second] = address.split('.').map(Number);
    return first === 10
        || (first === 172 && second >= 16 && second <= 31)
        || (first === 192 && second === 168);
}

function getLocalSubnetHosts(networkInterfaces) {
    const ownAddresses = new Set();
    const hosts = new Set();

    for (const entries of Object.values(networkInterfaces)) {
        for (const entry of entries || []) {
            if ((entry.family !== 'IPv4' && entry.family !== 4) || entry.internal
                || !net.isIPv4(entry.address) || !net.isIPv4(entry.netmask)
                || !isPrivateIpv4(entry.address)) continue;
            ownAddresses.add(entry.address);

            const address = ipv4ToNumber(entry.address);
            const mask = ipv4ToNumber(entry.netmask);
            const network = (address & mask) >>> 0;
            const broadcast = (network | (~mask >>> 0)) >>> 0;
            const hostCount = broadcast - network - 1;
            if (hostCount < 1 || hostCount > 1022) continue;

            for (let candidate = network + 1; candidate < broadcast; candidate += 1) {
                hosts.add(numberToIpv4(candidate));
            }
        }
    }

    return [...hosts].filter(address => !ownAddresses.has(address));
}

function probeLocalDevice(address, port, timeoutMs = 450) {
    return new Promise(resolve => {
        const socket = tls.connect({
            host: address,
            port,
            minVersion: 'TLSv1.2',
            rejectUnauthorized: false
        });
        let response = Buffer.alloc(0);
        let settled = false;

        const finish = peer => {
            if (settled) return;
            settled = true;
            socket.destroy();
            resolve(peer);
        };

        socket.setTimeout(timeoutMs);
        socket.once('secureConnect', () => {
            const request = Buffer.from(JSON.stringify({ control: 'discover' }));
            const header = Buffer.alloc(4);
            header.writeUInt32BE(request.length);
            socket.write(Buffer.concat([header, request]));
        });
        socket.on('data', chunk => {
            response = Buffer.concat([response, chunk]);
            if (response.length < 4) return;
            const length = response.readUInt32BE(0);
            if (length > 64 * 1024) {
                finish(null);
                return;
            }
            if (response.length < length + 4) return;
            try {
                const result = JSON.parse(response.subarray(4, length + 4).toString());
                if (result.ok && result.control === 'discover-response'
                    && typeof result.name === 'string'
                    && Number.isInteger(result.port)
                    && result.port >= 1 && result.port <= 65535) {
                    finish({ ip: address, port: result.port, name: result.name });
                } else {
                    finish(null);
                }
            } catch {
                finish(null);
            }
        });
        socket.once('timeout', () => finish(null));
        socket.once('error', () => finish(null));
        socket.once('close', () => finish(null));
    });
}

async function discoverLocalDevices(networkInterfaces, port, options = {}) {
    const hosts = getLocalSubnetHosts(networkInterfaces);
    const concurrency = options.concurrency || 32;
    const peers = [];
    let nextHost = 0;

    async function scanNextHost() {
        while (nextHost < hosts.length) {
            const address = hosts[nextHost];
            nextHost += 1;
            const peer = await probeLocalDevice(address, port, options.timeoutMs);
            if (peer) peers.push(peer);
        }
    }

    await Promise.all(Array.from(
        { length: Math.min(concurrency, hosts.length) },
        () => scanNextHost()
    ));
    return peers;
}

module.exports = { discoverLocalDevices, getLocalSubnetHosts, probeLocalDevice };
