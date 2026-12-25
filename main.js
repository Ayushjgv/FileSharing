
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const bonjour = require('bonjour')();
const net = require('net');
const fs = require('fs');
const path = require('path');
const { randomUUID, createHash, randomBytes, timingSafeEqual } = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const dns = require('dns').promises;
const os = require('os');
const execFileAsync = promisify(execFile);
const { listOnlinePeers } = require('./services/tailscale');
const { discoverLocalDevices } = require('./services/local-discovery');

const requestedPort = Number(process.env.PORT || 47652);
if (!Number.isInteger(requestedPort) || requestedPort < 1 || requestedPort > 65535) {
    throw new Error('PORT must be a valid TCP port between 1 and 65535');
}
let PORT = requestedPort;
const TAILNET_PORT = requestedPort || 47652;
const deviceName = os.hostname();
let tailscaleDeviceName = deviceName;

function getLanAddresses() {
    const addresses = [];
    for (const [interfaceName, entries] of Object.entries(os.networkInterfaces())) {
        for (const entry of entries || []) {
            if (entry.family === 'IPv4' && !entry.internal) addresses.push({
                address: entry.address,
                interfaceName
            });
        }
    }
    return addresses.sort((left, right) => {
        if (left.address === '192.168.137.1') return -1;
        if (right.address === '192.168.137.1') return 1;
        const rank = interfaceName =>
            /hotspot|local area connection/i.test(interfaceName) ? 0
                : /wi-?fi|wireless|wlan/i.test(interfaceName) ? 1
                    : 2;
        const leftRank = rank(left.interfaceName);
        const rightRank = rank(right.interfaceName);
        return leftRank - rightRank || left.address.localeCompare(right.address);
    });
}

function getLanIp() {
    return getLanAddresses()[0]?.address || '127.0.0.1';
}


let win;
let pendingDevices = [];
let windowReady = false;
let pendingFolders = new Map();
let folderPreviewCounter = 0;
const incomingTransfers = new Map();
const knownDevices = new Map();
const incomingRequests = new Map();
const approvedTransfers = new Map();
let hostedNetwork;
let localServiceBrowser;

function sendToRenderer(channel, ...args) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(channel, ...args);
    }
}

function normalizeAddress(address) {
    return address && address.startsWith('::ffff:') ? address.slice(7) : address;
}

function isTailscaleAddress(address) {
    if (!net.isIPv4(address)) return false;
    const octets = address.split('.').map(Number);
    return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

function rememberDevice(address, devicePort, name, network = 'local', sameComputer = false) {
    const device = { ip: address, port: devicePort, name: name || address, network, sameComputer };
    const key = `${address}:${devicePort}`;
    const previous = knownDevices.get(key);
    if (previous && previous.name === device.name
        && previous.network === device.network
        && previous.sameComputer === device.sameComputer) return;
    knownDevices.set(key, device);
    if (network !== 'local') return;
    if (windowReady) sendToRenderer("device-found", device.ip, device.port, device.name);
    else pendingDevices.push(device);
}

async function tryStartHotspot() {
    if (hostedNetwork) {
        sendToRenderer('hotspot-status', {
            ok: true,
            message: 'Hotspot is running. Connect the receiving PC to this Wi-Fi, then scan for devices.',
            ...hostedNetwork,
            ip: getLanIp(),
            port: PORT
        });
        return;
    }
    if (process.platform !== 'win32') {
        sendToRenderer('hotspot-status', {
            ok: false,
            message: 'Automatic hotspot setup is only available on Windows. Open hotspot settings manually, then connect both PCs to the same Wi-Fi.'
        });
        return;
    }

    const ssid = `FileShare-${randomBytes(3).toString('hex')}`;
    const password = randomBytes(12).toString('base64url');
    try {
        await execFileAsync('netsh', [
            'wlan', 'set', 'hostednetwork', 'mode=allow', `ssid=${ssid}`, `key=${password}`, 'keyUsage=persistent'
        ], { windowsHide: true, timeout: 15000 });
        await execFileAsync('netsh', ['wlan', 'start', 'hostednetwork'], {
            windowsHide: true,
            timeout: 15000
        });
        hostedNetwork = { ssid, password };
        sendToRenderer('hotspot-status', {
            ok: true,
            message: 'Hotspot started. Connect the receiving PC to this Wi-Fi, then scan for devices.',
            ...hostedNetwork,
            ip: getLanIp(),
            port: PORT
        });
    } catch (error) {
        hostedNetwork = null;
        sendToRenderer('hotspot-status', {
            ok: false,
            message: `Windows could not start its legacy hosted hotspot (${error.message}). Open Windows Mobile hotspot settings, connect both PCs to the same Wi-Fi, then use Scan again.`
        });
    }
}



function respondToControl(socket, result) {
    const payload = Buffer.from(JSON.stringify(result));
    const header = Buffer.alloc(4);
    header.writeUInt32BE(payload.length);
    socket.end(Buffer.concat([header, payload]));
}

function removeIncomingRequest(transferId) {
    const request = incomingRequests.get(transferId);
    if (!request) return;
    clearTimeout(request.timeout);
    incomingRequests.delete(transferId);
}

function handleIncomingRequest(socket, request) {
    if (typeof request.transferId !== 'string'
        || typeof request.label !== 'string'
        || !Number.isSafeInteger(request.totalBytes)
        || request.totalBytes < 0
        || !Number.isInteger(request.fileCount)
        || request.fileCount < 1) {
        respondToControl(socket, { ok: false, error: 'Invalid transfer request' });
        return;
    }
    if (!windowReady) {
        respondToControl(socket, { ok: false, error: 'The receiver app is not ready to approve transfers' });
        return;
    }

    if (incomingRequests.has(request.transferId) || approvedTransfers.has(request.transferId)) {
        respondToControl(socket, { ok: false, error: 'This transfer request was already received' });
        return;
    }

    const senderIp = normalizeAddress(socket.remoteAddress);
    const timeout = setTimeout(() => {
        incomingRequests.delete(request.transferId);
        respondToControl(socket, { ok: false, error: 'Transfer request expired without a response' });
        sendToRenderer('incoming-request-expired', request.transferId);
    }, 2 * 60 * 1000);
    incomingRequests.set(request.transferId, { socket, timeout });
    socket.once('close', () => removeIncomingRequest(request.transferId));
    sendToRenderer('incoming-transfer-request', {
        transferId: request.transferId,
        label: request.label,
        fileCount: request.fileCount,
        totalBytes: request.totalBytes,
        senderName: request.senderName || senderIp,
        senderIp
    });
}

function resolveIncomingRequest(transferId, accepted) {
    const pending = incomingRequests.get(transferId);
    if (!pending) return;
    removeIncomingRequest(transferId);

    if (!accepted) {
        respondToControl(pending.socket, { ok: false, error: 'The receiver declined the transfer' });
        sendToRenderer('incoming-request-resolved', transferId);
        return;
    }

    const timeout = setTimeout(() => approvedTransfers.delete(transferId), 30 * 60 * 1000);
    approvedTransfers.set(transferId, timeout);
    respondToControl(pending.socket, { ok: true });
    sendToRenderer('incoming-request-resolved', transferId);
}

// establish TCP server

const server = net.createServer((socket) => {
    let incoming = Buffer.alloc(0);
    let filestream = null;
    let metadata;
    let transferState;
    let headerParsed = false;
    let fileSettled = false;
    let fileReceivedBytes = 0;
    let receivedChecksum = Buffer.alloc(0);
    let fileHash;
    let destination;

    function respond(ok, error) {
        const response = Buffer.from(JSON.stringify({ ok, error }));
        const header = Buffer.alloc(4);
        header.writeUInt32BE(response.length);
        socket.end(Buffer.concat([header, response]));
    }

    function settleFile(ok, error) {
        if (fileSettled) return;
        fileSettled = true;
        if (!ok && transferState) transferState.failedFiles += 1;
        if (!ok && destination) {
            const removePartialFile = () => {
                fs.unlink(destination, unlinkError => {
                    if (unlinkError && unlinkError.code !== 'ENOENT') {
                        sendToRenderer('transfer-error', `Could not remove incomplete file ${path.basename(destination)}: ${unlinkError.message}`);
                    }
                });
            };
            if (filestream && !filestream.closed) filestream.once('close', removePartialFile);
            else removePartialFile();
        }
        const relativePath = metadata.relativePath || metadata.name;
        sendToRenderer('transfer-file-result', {
            transferId: metadata.transferId,
            relativePath,
            status: ok ? 'success' : 'failed',
            error: error ? error.message : null
        });

        if (transferState) {
            transferState.completedFiles += 1;
            if (transferState.completedFiles === transferState.fileCount && !transferState.completionNotified) {
                transferState.completionNotified = true;
                sendToRenderer('transfer-complete', {
                    transferId: metadata.transferId,
                    failedCount: transferState.failedFiles,
                    fileCount: transferState.fileCount
                });
                incomingTransfers.delete(metadata.transferId);
            }
        }
        respond(ok, error ? error.message : null);
    }

    socket.on('data', (chunk) => {
        if (fileSettled) return;
        incoming = Buffer.concat([incoming, chunk]);

        if (!headerParsed) {
            if (incoming.length < 4) return;

            const headerLength = incoming.readUInt32BE(0);
            if (headerLength > 64 * 1024) {
                socket.destroy(new Error('Transfer metadata is too large'));
                return;
            }
            if (incoming.length < 4 + headerLength) return;

            try {
                metadata = JSON.parse(incoming.subarray(4, 4 + headerLength).toString());
            } catch (error) {
                socket.destroy();
                return;
            }
            if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
                socket.destroy(new Error('Invalid transfer metadata'));
                return;
            }

            if (metadata.control === 'transfer-request') {
                handleIncomingRequest(socket, metadata);
                return;
            }
            if (metadata.control === 'discover') {
                respondToControl(socket, {
                    ok: true,
                    control: 'discover-response',
                    name: deviceName,
                    port: PORT
                });
                return;
            }
            if (metadata.control === 'transfer-complete') {
                const transfer = incomingTransfers.get(metadata.transferId);
                if (transfer && !transfer.completionNotified) {
                    transfer.completionNotified = true;
                    sendToRenderer('transfer-complete', {
                        transferId: metadata.transferId,
                        failedCount: metadata.failedCount || transfer.failedFiles,
                        fileCount: transfer.fileCount
                    });
                }
                incomingTransfers.delete(metadata.transferId);
                clearTimeout(approvedTransfers.get(metadata.transferId));
                approvedTransfers.delete(metadata.transferId);
                socket.end();
                return;
            }
            if (!Number.isSafeInteger(metadata.size) || metadata.size < 0
                || typeof metadata.transferId !== 'string'
                || (metadata.totalBytes !== undefined
                    && (!Number.isSafeInteger(metadata.totalBytes) || metadata.totalBytes < 0))
                || (metadata.fileCount !== undefined
                    && (!Number.isSafeInteger(metadata.fileCount) || metadata.fileCount < 1))) {
                socket.destroy(new Error('Invalid file transfer metadata'));
                return;
            }
            const sourceIp = normalizeAddress(socket.remoteAddress);
            if ((metadata.requiresApproval === true || isTailscaleAddress(sourceIp))
                && !approvedTransfers.has(metadata.transferId)) {
                socket.destroy(new Error('Transfer has not been approved by the receiver'));
                return;
            }
            headerParsed = true;
            fileHash = createHash('sha256');
            const transferId = metadata.transferId;
            transferState = incomingTransfers.get(transferId);
            if (!transferState) {
                transferState = {
                    totalBytes: metadata.totalBytes || metadata.size,
                    receivedBytes: 0,
                    fileCount: metadata.fileCount || 1,
                    completedFiles: 0,
                    failedFiles: 0
                };
                incomingTransfers.set(transferId, transferState);
                sendToRenderer('transfer-start', {
                    transferId,
                    label: metadata.label || metadata.folderName || metadata.name,
                    folderName: metadata.folderName || null,
                    totalBytes: transferState.totalBytes,
                    fileCount: transferState.fileCount,
                    files: null,
                    direction: 'received',
                    peerName: metadata.senderName || sourceIp,
                    peerIp: sourceIp,
                    network: isTailscaleAddress(sourceIp) ? 'tailscale' : 'local'
                });
            }
            sendToRenderer('transfer-file', {
                transferId,
                relativePath: metadata.relativePath || metadata.name,
                size: metadata.size
            });
            try {
                const safeName = path.basename(metadata.name || 'received-file');
                if (typeof metadata.folderName === 'string' && metadata.folderName) {
                    const folderName = path.basename(metadata.folderName).replace(/[^a-zA-Z0-9_. -]/g, '_');
                    const safeRelativePath = String(metadata.relativePath || safeName)
                        .replace(/\\/g, '/')
                        .split('/')
                        .filter(part => part && part !== '..' && part !== '.' && !part.includes(':'))
                        .join(path.sep);
                    destination = path.join(process.cwd(), `received_${folderName}`, safeRelativePath);
                    fs.mkdirSync(path.dirname(destination), { recursive: true });
                } else {
                    destination = path.join(process.cwd(), `received_${safeName}`);
                }

                filestream = fs.createWriteStream(destination);
                filestream.once('error', error => {
                    settleFile(false, error);
                });
                filestream.once('finish', () => settleFile(true));
            } catch (error) {
                settleFile(false, error);
                return;
            }
            incoming = incoming.subarray(4 + headerLength);
        }

        if (headerParsed && incoming.length > 0 && filestream && !fileSettled) {
            const bytesRemaining = Number(metadata.size) - fileReceivedBytes;
            const payloadLength = Math.min(incoming.length, bytesRemaining);
            if (payloadLength > 0) {
                const chunkToWrite = incoming.subarray(0, payloadLength);
                fileReceivedBytes += chunkToWrite.length;
                fileHash.update(chunkToWrite);
                const canContinue = filestream.write(chunkToWrite);
                if (!canContinue) {
                    socket.pause();
                    filestream.once('drain', () => socket.resume());
                }
                transferState.receivedBytes += chunkToWrite.length;
                sendToRenderer('transfer-progress', {
                    transferId: metadata.transferId,
                    transferredBytes: transferState.receivedBytes,
                    totalBytes: transferState.totalBytes
                });
            }
            const trailer = incoming.subarray(payloadLength);
            if (trailer.length > 0) receivedChecksum = Buffer.concat([receivedChecksum, trailer]);
            if (receivedChecksum.length > 32) {
                settleFile(false, new Error('Invalid checksum trailer'));
                filestream.destroy();
            }
            incoming = Buffer.alloc(0);
        }
    });

    socket.on('end', () => {
        if (!filestream || fileSettled) return;
        if (fileReceivedBytes !== Number(metadata.size)) {
            settleFile(false, new Error(`Expected ${metadata.size} bytes but received ${fileReceivedBytes}`));
            filestream.destroy();
            return;
        }
        if (metadata.checksumVersion === 1) {
            const expectedChecksum = fileHash.digest();
            if (receivedChecksum.length !== expectedChecksum.length
                || !timingSafeEqual(receivedChecksum, expectedChecksum)) {
                settleFile(false, new Error('SHA-256 checksum mismatch; file contents were not accepted'));
                filestream.destroy();
                return;
            }
        }
        filestream.end();
    });

    socket.on('error', (error) => {
        if (!fileSettled && metadata && filestream) {
            settleFile(false, error);
            filestream.destroy();
        } else {
            sendToRenderer('transfer-error', `Transfer error: ${error.message}`);
        }
    });

    socket.on('close', () => {
        if (!fileSettled && filestream && !socket.readableEnded) {
            filestream.destroy(new Error('Connection closed before the file finished'));
        }
    });

});


function scanLocalDevices() {
    if (localServiceBrowser) return;
    localServiceBrowser = bonjour.find({ type: 'fileshare' }, service => {
        if (service.port === PORT) return;

        const sameComputer = String(service.name || '').startsWith(`${deviceName} - FileSharing`);
        const address = sameComputer
            ? '127.0.0.1'
            : (service.addresses || []).find(candidate => net.isIPv4(candidate));
        if (!address) return;

        rememberDevice(address, service.port, service.name, 'local', sameComputer);
    });
}

async function scanLocalNetwork() {
    try {
        const peers = await discoverLocalDevices(os.networkInterfaces(), PORT);
        for (const peer of peers) {
            const sameComputer = peer.name === deviceName;
            rememberDevice(
                sameComputer ? '127.0.0.1' : peer.ip,
                peer.port,
                `${peer.name} - FileSharing ${peer.port}`,
                'local',
                sameComputer
            );
        }
    } catch (error) {
        sendToRenderer('transfer-error', `Could not scan the local network: ${error.message}`);
    } finally {
        sendToRenderer('local-scan-complete');
    }
}

function startTransferServer() {
    const handleListenError = error => {
        if (error.code === 'EADDRINUSE' && !process.env.PORT && requestedPort !== 0) {
            PORT = 0;
            startTransferServer();
            return;
        }
        sendToRenderer('transfer-error', `Could not listen for transfers on port ${PORT}: ${error.message}`);
    };
    server.once('error', handleListenError);
    server.listen(PORT, '0.0.0.0', () => {
        server.removeListener('error', handleListenError);
        PORT = server.address().port;
        bonjour.publish({
            name: `${deviceName} - FileSharing ${PORT}`,
            type: 'fileshare',
            port: PORT
        });
        scanLocalDevices();
        scanLocalNetwork();
        sendToRenderer('my-port', PORT, getLanIp(), deviceName);
    });
}

startTransferServer();



//sendfile

function sendfile(ip, port, filepath, totalsize, transferInfo) {
    const client = new net.Socket();
    client.setNoDelay(true);
    client.setKeepAlive(true, 10000);

    return new Promise((resolve, reject) => {
        let response = Buffer.alloc(0);
        let readStream;
        let settled = false;
        const fileHash = createHash('sha256');
        const fail = error => {
            if (settled) return;
            settled = true;
            if (readStream) readStream.destroy();
            client.destroy();
            reject(error);
        };

        client.connect(port, ip, () => {
            const metadata = Buffer.from(JSON.stringify({
                name: path.basename(filepath),
                size: totalsize,
                transferId: transferInfo.transferId,
                totalBytes: transferInfo.totalBytes,
                fileCount: transferInfo.fileCount,
                folderName: transferInfo.folderName,
                relativePath: transferInfo.relativePath,
                senderName: transferInfo.network === 'tailscale' ? tailscaleDeviceName : deviceName,
                label: transferInfo.label,
                checksumVersion: 1,
                requiresApproval: transferInfo.network === 'tailscale'
            }));
            const header = Buffer.alloc(4);
            header.writeUInt32BE(metadata.length);

            client.cork();
            client.write(header);
            client.write(metadata);
            client.uncork();

            readStream = fs.createReadStream(filepath, { highWaterMark: 4 * 1024 * 1024 });
            readStream.on('data', chunk => {
                fileHash.update(chunk);
                transferInfo.progress.sentBytes += chunk.length;
                sendToRenderer('transfer-progress', {
                    transferId: transferInfo.transferId,
                    transferredBytes: transferInfo.progress.sentBytes,
                    totalBytes: transferInfo.totalBytes
                });
            });
            readStream.on('error', fail);
            readStream.on('end', () => {
                client.write(fileHash.digest());
                client.end();
            });
            readStream.pipe(client, { end: false });
        });

        client.on('data', chunk => {
            response = Buffer.concat([response, chunk]);
            if (response.length < 4) return;
            const responseLength = response.readUInt32BE(0);
            if (response.length < 4 + responseLength) return;
            try {
                const result = JSON.parse(response.subarray(4, 4 + responseLength).toString());
                if (result.ok) {
                    settled = true;
                    resolve();
                } else {
                    fail(new Error(result.error || 'Receiver could not save this file'));
                }
            } catch (error) {
                fail(new Error(`Invalid receiver response: ${error.message}`));
            }
        });

        client.on('close', () => {
            if (!settled) fail(new Error('Connection closed before the receiver confirmed the file'));
        });

        client.on('error', fail);
    });
}

function requestTransferApproval(ip, port, transferInfo) {
    return new Promise((resolve, reject) => {
        const client = new net.Socket();
        let response = Buffer.alloc(0);
        let settled = false;
        const finish = (error) => {
            if (settled) return;
            settled = true;
            client.destroy();
            if (error) reject(error);
            else resolve();
        };

        client.setTimeout(2 * 60 * 1000);
        client.once('timeout', () => finish(new Error('The receiver did not respond to the transfer request')));
        client.once('error', error => finish(new Error(`Could not request receiver approval: ${error.message}`)));
        client.on('data', chunk => {
            response = Buffer.concat([response, chunk]);
            if (response.length < 4) return;
            const responseLength = response.readUInt32BE(0);
            if (responseLength > 64 * 1024) {
                finish(new Error('Receiver returned an invalid approval response'));
                return;
            }
            if (response.length < 4 + responseLength) return;
            try {
                const result = JSON.parse(response.subarray(4, 4 + responseLength).toString());
                if (result.ok) finish();
                else finish(new Error(result.error || 'The receiver declined the transfer'));
            } catch (error) {
                finish(new Error(`Invalid receiver approval response: ${error.message}`));
            }
        });
        client.connect(port, ip, () => {
            const payload = Buffer.from(JSON.stringify({
                control: 'transfer-request',
                transferId: transferInfo.transferId,
                senderName: tailscaleDeviceName,
                label: transferInfo.label,
                totalBytes: transferInfo.totalBytes,
                fileCount: transferInfo.fileCount
            }));
            const header = Buffer.alloc(4);
            header.writeUInt32BE(payload.length);
            client.write(Buffer.concat([header, payload]));
        });
        client.once('close', () => {
            if (!settled) finish(new Error('Connection closed before the receiver responded'));
        });
    });
}

function notifyTransferComplete(ip, port, transferId, failedCount) {
    return new Promise((resolve, reject) => {
        const client = new net.Socket();
        const metadata = Buffer.from(JSON.stringify({
            control: 'transfer-complete',
            transferId,
            failedCount
        }));
        const header = Buffer.alloc(4);
        header.writeUInt32BE(metadata.length);
        client.setTimeout(5000);
        client.once('error', reject);
        client.once('timeout', () => {
            client.destroy();
            reject(new Error('Timed out notifying the receiver that the transfer finished'));
        });
        client.connect(port, ip, () => {
            client.end(Buffer.concat([header, metadata]));
        });
        client.once('close', () => resolve());
    });
}

async function startTransfer(ip, port, files, folderName = null) {
    if (files.length === 0) {
        win.webContents.send('transfer-error', 'The selected folder contains no files');
        return;
    }

    const transferId = randomUUID();
    const totalBytes = files.reduce((total, file) => total + file.size, 0);
    const transferInfo = {
        transferId,
        totalBytes,
        fileCount: files.length,
        folderName,
        label: folderName || (files.length === 1 ? path.basename(files[0].absolutePath) : `${files.length} files`),
        progress: { sentBytes: 0 }
    };

    const peer = knownDevices.get(`${ip}:${port}`);
    transferInfo.network = isTailscaleAddress(ip)
        ? 'tailscale'
        : (peer && peer.network || 'local');
    sendToRenderer('transfer-start', {
        transferId,
        label: transferInfo.label,
        folderName,
        totalBytes,
        fileCount: files.length,
        direction: 'sent',
        peerName: peer ? peer.name : ip,
        peerIp: ip,
        network: transferInfo.network,
        files: files.map(file => ({
            relativePath: file.relativePath || path.basename(file.absolutePath),
            size: file.size,
            status: 'pending'
        }))
    });

    if (transferInfo.network === 'tailscale') {
        try {
            await requestTransferApproval(ip, port, transferInfo);
        } catch (error) {
            for (const file of files) {
                sendToRenderer('transfer-file-result', {
                    transferId,
                    relativePath: file.relativePath || path.basename(file.absolutePath),
                    status: 'failed',
                    error: error.message
                });
            }
            sendToRenderer('transfer-complete', {
                transferId,
                failedCount: files.length,
                fileCount: files.length
            });
            return;
        }
    }

    let failedCount = 0;
    let nextFile = 0;
    async function transferNextFile() {
        while (nextFile < files.length) {
            const file = files[nextFile++];
            const relativePath = file.relativePath || path.basename(file.absolutePath);
            try {
                await sendfile(ip, port, file.absolutePath, file.size, {
                    ...transferInfo,
                    relativePath
                });
                sendToRenderer('transfer-file-result', {
                    transferId,
                    relativePath,
                    status: 'success'
                });
            } catch (error) {
                failedCount += 1;
                sendToRenderer('transfer-file-result', {
                    transferId,
                    relativePath,
                    status: 'failed',
                    error: error.message
                });
            }
        }
    }
    const concurrency = Math.min(4, files.length);
    await Promise.all(Array.from({ length: concurrency }, () => transferNextFile()));
    try {
        await notifyTransferComplete(ip, port, transferId, failedCount);
    } catch (error) {
        sendToRenderer('transfer-error', error.message);
    }
    sendToRenderer('transfer-complete', { transferId, failedCount, fileCount: files.length });
}

//ipc handle things

ipcMain.on('tailscale-search', async (event, requestedName = '', requestId = 0) => {
    try {
        const query = String(requestedName).trim().toLocaleLowerCase();
        const status = await listOnlinePeers(TAILNET_PORT);
        tailscaleDeviceName = status.self.name || deviceName;
        const localInstances = Array.from(knownDevices.values())
            .filter(device => device.sameComputer)
            .map(device => ({ ...device, network: 'local-instance' }));
        const peers = [...status.peers, ...localInstances];
        const matches = query
            ? peers.filter(peer => peer.name.toLocaleLowerCase().includes(query)
                || (peer.hostName || '').toLocaleLowerCase().includes(query)
                || peer.ip.includes(query))
            : peers;
        for (const peer of matches) {
            if (peer.network !== 'local-instance') rememberDevice(peer.ip, peer.port, peer.name, 'tailscale');
        }
        sendToRenderer('tailscale-peers', {
            peers: matches,
            query: requestedName,
            self: status.self,
            requestId
        });
    } catch (error) {
        const query = String(requestedName).trim().toLocaleLowerCase();
        const localInstances = Array.from(knownDevices.values())
            .filter(device => device.sameComputer)
            .map(device => ({ ...device, network: 'local-instance' }))
            .filter(peer => !query || peer.name.toLocaleLowerCase().includes(query) || peer.ip.includes(query));
        sendToRenderer('tailscale-peers', {
            peers: localInstances,
            query: requestedName,
            error: error.message,
            requestId
        });
    }
});

ipcMain.on('transfer-request-decision', (event, transferId, accepted) => {
    if (typeof transferId !== 'string' || typeof accepted !== 'boolean') return;
    resolveIncomingRequest(transferId, accepted);
});

ipcMain.on('send-file', async (event, ip, port, peerName) => {

    try {
        const result = await dialog.showOpenDialog({
            properties: ['openFile','multiSelections'],
        });

        if (!result.canceled) {
            const files = [];
            for (const filePath of result.filePaths) {
                try {
                    const stats = fs.statSync(filePath);
                    files.push({
                        absolutePath: filePath,
                        relativePath: path.basename(filePath),
                        size: stats.size
                    });
                } catch (error) {
                    sendToRenderer('transfer-error', `Could not prepare ${path.basename(filePath)}: ${error.message}`);
                }
            }
            if (files.length > 0) {
                if (peerName) {
                    const key = `${ip}:${port}`;
                    const existing = knownDevices.get(key);
                    knownDevices.set(key, {
                        ip,
                        port,
                        name: peerName,
                        network: existing ? existing.network : (isTailscaleAddress(ip) ? 'tailscale' : 'local')
                    });
                }
                startTransfer(ip, port, files);
            }
        }
    } catch (error) {
        sendToRenderer('transfer-error', `Could not open the file picker: ${error.message}`);
    }
});


function scanFolder(folderPath) {
    const files = [];

    function walk(currentPath, relativeDirectory) {
        let entries;
        try {
            entries = fs.readdirSync(currentPath, { withFileTypes: true });
        } catch (error) {
            sendToRenderer('transfer-error', `Could not read folder ${currentPath}: ${error.message}`);
            return;
        }
        for (const entry of entries) {
            const absolutePath = path.join(currentPath, entry.name);
            const relativePath = relativeDirectory
                ? path.join(relativeDirectory, entry.name)
                : entry.name;

            if (entry.isDirectory()) {
                walk(absolutePath, relativePath);
            } else if (entry.isFile()) {
                try {
                    files.push({
                        absolutePath,
                        relativePath: relativePath.split(path.sep).join('/'),
                        size: fs.statSync(absolutePath).size
                    });
                } catch (error) {
                    sendToRenderer('transfer-error', `Could not prepare ${relativePath}: ${error.message}`);
                }
            }
        }
    }

    walk(folderPath, '');
    return files;
}

function previewFolder(ip, port, folderPath) {
    if (!fs.existsSync(folderPath) || !fs.statSync(folderPath).isDirectory()) return;

    const folderName = path.basename(folderPath);
    const files = scanFolder(folderPath);
    const previewId = `folder-${++folderPreviewCounter}`;

    pendingFolders.set(previewId, { folderPath, folderName, files, ip, port });
    win.webContents.send('folder-preview', {
        previewId,
        folderName,
        files: files.map(file => ({ relativePath: file.relativePath, size: file.size }))
    });
}

ipcMain.on('send-folder', async (event, ip, port, peerName) => {
    if (!ip || !port) {
        win.webContents.send('transfer-error', 'Select a device before choosing a folder');
        return;
    }

    try {
        if (peerName) {
            const key = `${ip}:${port}`;
            const existing = knownDevices.get(key);
            knownDevices.set(key, {
                ip,
                port,
                name: peerName,
                network: existing ? existing.network : (isTailscaleAddress(ip) ? 'tailscale' : 'local')
            });
        }
        const result = await dialog.showOpenDialog({
            properties: ['openDirectory']
        });

        if (!result.canceled && result.filePaths[0]) {
            previewFolder(ip, port, result.filePaths[0]);
        }
    } catch (error) {
        sendToRenderer('transfer-error', `Could not open the folder picker: ${error.message}`);
    }
});

ipcMain.on('send-folder-confirm', (event, previewId, selectedRelativePaths) => {
    const pending = pendingFolders.get(previewId);
    if (!pending) return;

    const selected = new Set(selectedRelativePaths);
    const files = pending.files.filter(file => selected.has(file.relativePath));
    startTransfer(pending.ip, pending.port, files, pending.folderName);
    pendingFolders.delete(previewId);
});

ipcMain.on('dropped-files', (event, filepaths, ip, port) => {
    const files = [];
    for (const filePath of filepaths) {
        try {
            const stats = fs.statSync(filePath);
            if (stats.isDirectory()) {
                previewFolder(ip, port, filePath);
            } else if (stats.isFile()) {
                files.push({
                    absolutePath: filePath,
                    relativePath: path.basename(filePath),
                    size: stats.size
                });
            }
        } catch (error) {
            sendToRenderer('transfer-error', `Could not prepare dropped item ${path.basename(filePath)}: ${error.message}`);
        }
    }
    if (files.length > 0) startTransfer(ip, port, files);
});

ipcMain.on('hotspot-start', () => {
    tryStartHotspot();
});

ipcMain.on('hotspot-open-settings', async (event, mode) => {
    try {
        if (process.platform === 'win32') {
            await shell.openExternal(mode === 'wifi' ? 'ms-settings:network-wifi' : 'ms-settings:network-mobilehotspot');
        } else if (process.platform === 'darwin') {
            execFile('open', ['x-apple.systempreferences:com.apple.wifi'], error => {
                if (error) sendToRenderer('hotspot-status', {
                    ok: false,
                    message: `Could not open Wi-Fi settings: ${error.message}`
                });
            });
        } else {
            execFile('nm-connection-editor', [], { detached: true, stdio: 'ignore' }, error => {
                if (error) sendToRenderer('hotspot-status', {
                    ok: false,
                    message: `Could not open NetworkManager settings. Open your system's network settings to join or create the hotspot. (${error.message})`
                });
            }).unref();
        }
    } catch (error) {
        sendToRenderer('hotspot-status', {
            ok: false,
            message: `Could not open hotspot settings: ${error.message}`
        });
    }
});


ipcMain.on('connect-manual', (event, ip, requestedPort) => {
    const port = Number(requestedPort);
    if (!net.isIPv4(ip) || !Number.isInteger(port) || port < 1 || port > 65535) {
        win.webContents.send('manual-device-error', 'Enter a valid IPv4 address and port');
        return;
    }

    const probe = new net.Socket();
    probe.setTimeout(2500);

    probe.connect(port, ip, async () => {
        probe.destroy();
        let name = ip;
        try {
            const hostnames = await dns.reverse(ip);
            if (hostnames.length > 0) name = hostnames[0].replace(/\.$/, '');
        } catch (error) {
            if (error.code !== 'ENOTFOUND' && error.code !== 'ENODATA' && error.code !== 'ECONNREFUSED') {
                sendToRenderer('manual-device-error', `Could not look up the device name: ${error.message}`);
            }
        }
        knownDevices.set(`${ip}:${port}`, { ip, port, name });
        sendToRenderer('manual-device', ip, port, name);
    });

    probe.on('timeout', () => {
        probe.destroy();
        win.webContents.send('manual-device-error', 'Connection timed out');
    });

    probe.on('error', (error) => {
        win.webContents.send('manual-device-error', `Could not reach ${ip}:${port} (${error.code || error.message})`);
    });
});

ipcMain.on('reload-please', () => {
    for (const device of knownDevices.values()) {
        if (device.network === 'local') {
            sendToRenderer('device-found', device.ip, device.port, device.name);
        }
    }
    scanLocalNetwork();
});







const createWindow =()=>{
    win = new BrowserWindow({
        width:950,
        height:700,
        minWidth:760,
        minHeight:620,
        webPreferences:{
            nodeIntegration:true,
            contextIsolation:false
        }
    });

    win.loadFile("index.html");

     win.webContents.on("did-finish-load", () => {
        windowReady = true;
        win.webContents.send('my-port', PORT, getLanIp(), deviceName);

        // send buffered devices
        pendingDevices.forEach(d => {
            win.webContents.send("device-found", d.ip, d.port, d.name);
        });

        pendingDevices = [];
    });
}

app.on('before-quit', () => {
    if (server.listening) server.close();
    bonjour.destroy();
    for (const [transferId, request] of incomingRequests) {
        clearTimeout(request.timeout);
        respondToControl(request.socket, { ok: false, error: 'The receiver app is closing' });
        incomingRequests.delete(transferId);
    }
    for (const timeout of approvedTransfers.values()) clearTimeout(timeout);
    approvedTransfers.clear();
    if (hostedNetwork) {
        execFile('netsh', ['wlan', 'stop', 'hostednetwork'], { windowsHide: true }, error => {
            if (error) console.error(`Could not stop Windows hotspot on exit: ${error.message}`);
        });
    }
});

app.whenReady().then(()=>{
    createWindow();
})