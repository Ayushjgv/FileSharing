const test = require('node:test');
const assert = require('node:assert/strict');
const tls = require('node:tls');
const selfsigned = require('selfsigned');
const {
    discoverLocalDevices,
    getLocalSubnetHosts,
    probeLocalDevice
} = require('../services/local-discovery');

test('enumerates private subnet hosts without including local addresses', () => {
    const hosts = getLocalSubnetHosts({
        ethernet: [{
            address: '192.168.56.2',
            netmask: '255.255.255.248',
            family: 'IPv4',
            internal: false
        }],
        vpn: [{
            address: '100.90.1.2',
            netmask: '255.255.255.0',
            family: 'IPv4',
            internal: false
        }]
    });

    assert.deepEqual(hosts, [
        '192.168.56.1',
        '192.168.56.3',
        '192.168.56.4',
        '192.168.56.5',
        '192.168.56.6'
    ]);
});

test('ignores private subnets too large to scan safely', () => {
    const hosts = getLocalSubnetHosts({
        ethernet: [{
            address: '10.0.0.2',
            netmask: '255.0.0.0',
            family: 4,
            internal: false
        }]
    });

    assert.deepEqual(hosts, []);
});

test('discovers only a FileSharing peer using its discovery response', async () => {
    const credentials = selfsigned.generate([{ name: 'commonName', value: 'vm-test' }], {
        days: 1,
        keySize: 2048
    });
    const peerServer = tls.createServer({
        key: credentials.private,
        cert: credentials.cert,
        minVersion: 'TLSv1.2'
    }, socket => {
        let request = Buffer.alloc(0);
        socket.on('data', chunk => {
            request = Buffer.concat([request, chunk]);
            if (request.length < 4) return;
            const length = request.readUInt32BE(0);
            if (request.length < length + 4) return;
            const metadata = JSON.parse(request.subarray(4, length + 4).toString());
            assert.equal(metadata.control, 'discover');
            const response = Buffer.from(JSON.stringify({
                ok: true,
                control: 'discover-response',
                name: 'vm-test',
                port: 47652
            }));
            const header = Buffer.alloc(4);
            header.writeUInt32BE(response.length);
            socket.end(Buffer.concat([header, response]));
        });
    });

    await new Promise(resolve => peerServer.listen(0, '127.0.0.1', resolve));
    const { port } = peerServer.address();
    try {
        const peer = await probeLocalDevice('127.0.0.1', port);
        assert.deepEqual(peer, { ip: '127.0.0.1', port: 47652, name: 'vm-test' });
    } finally {
        await new Promise((resolve, reject) => peerServer.close(error => error ? reject(error) : resolve()));
    }
});
