const fs = require('fs');
const path = require('path');
const tls = require('tls');
const selfsigned = require('selfsigned');

async function loadOrCreateTlsCredentials(directory, commonName) {
    const keyPath = path.join(directory, 'transfer-tls.key');
    const certPath = path.join(directory, 'transfer-tls.crt');
    const keyExists = fs.existsSync(keyPath);
    const certExists = fs.existsSync(certPath);

    if (keyExists !== certExists) {
        throw new Error('TLS key and certificate are incomplete. Remove both transfer-tls files and restart the app.');
    }

    if (keyExists) {
        const credentials = {
            key: await fs.promises.readFile(keyPath),
            cert: await fs.promises.readFile(certPath)
        };
        tls.createSecureContext(credentials);
        return credentials;
    }

    await fs.promises.mkdir(directory, { recursive: true });
    const generated = selfsigned.generate(
        [{ name: 'commonName', value: commonName }],
        { algorithm: 'sha256', days: 3650, keySize: 2048 }
    );
    const credentials = { key: generated.private, cert: generated.cert };
    tls.createSecureContext(credentials);
    await fs.promises.writeFile(keyPath, credentials.key, { mode: 0o600, flag: 'wx' });
    try {
        await fs.promises.writeFile(certPath, credentials.cert, { mode: 0o644, flag: 'wx' });
    } catch (error) {
        await fs.promises.rm(keyPath, { force: true });
        throw error;
    }
    return credentials;
}

module.exports = { loadOrCreateTlsCredentials };
