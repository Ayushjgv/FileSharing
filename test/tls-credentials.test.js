const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadOrCreateTlsCredentials } = require('../services/tls-credentials');

test('creates TLS credentials once and reuses the persistent certificate', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fileshare-tls-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

    const first = await loadOrCreateTlsCredentials(directory, 'test-device');
    const second = await loadOrCreateTlsCredentials(directory, 'test-device');

    assert.equal(first.key.toString(), second.key.toString());
    assert.equal(first.cert.toString(), second.cert.toString());
    assert.equal(fs.existsSync(path.join(directory, 'transfer-tls.key')), true);
    assert.equal(fs.existsSync(path.join(directory, 'transfer-tls.crt')), true);
});

test('rejects an incomplete persisted TLS keypair', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fileshare-tls-incomplete-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    fs.writeFileSync(path.join(directory, 'transfer-tls.key'), 'incomplete');

    await assert.rejects(
        loadOrCreateTlsCredentials(directory, 'test-device'),
        /TLS key and certificate are incomplete/
    );
});
