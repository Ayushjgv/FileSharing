const test = require('node:test');
const assert = require('node:assert/strict');
const { parseTailscaleStatus } = require('../services/tailscale');

test('parses online tailnet peers and excludes offline and non-tailnet addresses', () => {
    const result = parseTailscaleStatus({
        BackendState: 'Running',
        Self: {
            HostName: 'sender-pc',
            TailscaleIPs: ['100.72.10.4', 'fd7a:115c:a1e0::4']
        },
        Peer: {
            first: {
                Online: true,
                HostName: 'receiver-pc',
                DNSName: 'receiver-pc.example.ts.net.',
                TailscaleIPs: ['100.90.20.8']
            },
            second: {
                Online: false,
                HostName: 'sleeping-pc',
                TailscaleIPs: ['100.100.20.8']
            },
            third: {
                Online: true,
                HostName: 'invalid-peer',
                TailscaleIPs: ['192.168.1.8']
            }
        }
    }, 47652);

    assert.deepEqual(result.self, { ip: '100.72.10.4', name: 'sender-pc' });
    assert.deepEqual(result.peers, [{
        ip: '100.90.20.8',
        port: 47652,
        name: 'receiver-pc.example.ts.net',
        hostName: 'receiver-pc'
    }]);
});

test('rejects status when Tailscale is not running', () => {
    assert.throws(
        () => parseTailscaleStatus({ BackendState: 'Stopped', Peer: {} }, 47652),
        /Tailscale is not connected/
    );
});

test('rejects a non-object status document', () => {
    assert.throws(
        () => parseTailscaleStatus(null, 47652),
        /invalid status structure/
    );
});
