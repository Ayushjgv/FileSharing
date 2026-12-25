
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const dgram = require('dgram');
const WebSocket = require('ws');
const bonjour = require('bonjour')();
const net = require('net');
const fs = require('fs');
const path = require('path');
const { randomUUID, createHash, randomBytes, timingSafeEqual } = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const dns = require('dns').promises;
const http = require('http');
const express = require('express');
const QRCode = require('qrcode');
const PORT = process.env.PORT || (5000 + Math.floor(Math.random() * 1000));
const os=require('os');
const execFileAsync = promisify(execFile);

const devicename = os.hostname();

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
let port;
let ip;

//buffer pending devices


let pendingDevices = [];
let windowReady = false;
let pendingFolders = new Map();
let folderPreviewCounter = 0;
const incomingTransfers = new Map();
const knownDevices = new Map();
const phoneShares = new Map();
let phoneShareServer;
let phoneSharePort;
let hostedNetwork;

function sendToRenderer(channel, ...args) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(channel, ...args);
    }
}

function normalizeAddress(address) {
    return address && address.startsWith('::ffff:') ? address.slice(7) : address;
}

function rememberDevice(ip, port, name) {
    const device = { ip, port, name: name || ip };
    const key = `${ip}:${port}`;
    const previous = knownDevices.get(key);
    if (previous && previous.name === device.name) return;
    knownDevices.set(key, device);
    if (windowReady) sendToRenderer("device-found", device.ip, device.port, device.name);
    else pendingDevices.push(device);
}

function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, character => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    })[character]);
}

function createPhoneShareApp() {
    const webApp = express();
    webApp.disable('x-powered-by');

    webApp.get('/phone-share/:token', (request, response) => {
        const share = phoneShares.get(request.params.token);
        if (!share) {
            response.status(404).send('This share link is invalid or has expired.');
            return;
        }
        const fileItems = share.files.map((file, index) =>
            `<li><a href="/phone-share/${share.token}/files/${index}">${escapeHtml(file.relativePath)}</a><span>${file.size} bytes</span></li>`
        ).join('');
        response.set('Cache-Control', 'no-store');
        response.type('html').send(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Files from ${escapeHtml(devicename)}</title><style>body{font:16px system-ui;max-width:760px;margin:32px auto;padding:0 18px;color:#172033}h1{font-size:24px}p{color:#475569}ul{padding:0;list-style:none}li{display:flex;justify-content:space-between;gap:16px;padding:14px 4px;border-bottom:1px solid #ddd}a{overflow-wrap:anywhere;color:#2454c4}span{white-space:nowrap;color:#64748b}@media(max-width:520px){li{display:block}span{display:block;margin-top:6px}}</style><h1>Files shared from ${escapeHtml(devicename)}</h1><p>Tap a file to download it. This link supports byte-range requests; compatible browsers and download managers can resume interrupted downloads.</p><ul>${fileItems}</ul></html>`);
    });

    webApp.get('/phone-share/:token/files/:index', (request, response) => {
        const share = phoneShares.get(request.params.token);
        const index = Number(request.params.index);
        if (!share || !Number.isInteger(index) || index < 0 || index >= share.files.length) {
            response.sendStatus(404);
            return;
        }
        const file = share.files[index];
        let stats;
        try {
            stats = fs.statSync(file.absolutePath);
        } catch (error) {
            response.status(404).send(`File is no longer available: ${escapeHtml(error.message)}`);
            return;
        }
        if (!stats.isFile()) {
            response.status(404).send('The selected file is no longer available.');
            return;
        }

        const encodedName = encodeURIComponent(path.basename(file.relativePath)).replace(/['()*]/g, character =>
            `%${character.charCodeAt(0).toString(16).toUpperCase()}`
        );
        response.set({
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-store',
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename="download"; filename*=UTF-8''${encodedName}`
        });

        let start = 0;
        let end = stats.size - 1;
        const range = request.get('Range');
        if (range) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(range);
            if (!match || (!match[1] && !match[2])) {
                response.set('Content-Range', `bytes */${stats.size}`).status(416).end();
                return;
            }
            if (!match[1]) {
                const suffixLength = Number(match[2]);
                start = Math.max(0, stats.size - suffixLength);
            } else {
                start = Number(match[1]);
                if (match[2]) end = Math.min(end, Number(match[2]));
            }
            if (start >= stats.size || end < start) {
                response.set('Content-Range', `bytes */${stats.size}`).status(416).end();
                return;
            }
            response.status(206);
            response.set('Content-Range', `bytes ${start}-${end}/${stats.size}`);
        }

        response.set('Content-Length', String(Math.max(0, end - start + 1)));
        if (stats.size === 0) {
            response.end();
            return;
        }
        const stream = fs.createReadStream(file.absolutePath, { start, end });
        stream.on('error', error => {
            sendToRenderer('phone-share-error', `Could not read ${file.relativePath}: ${error.message}`);
            if (!response.headersSent) response.status(500).end('File read failed.');
            else response.destroy(error);
        });
        stream.pipe(response);
    });

    return webApp;
}

async function ensurePhoneShareServer() {
    if (phoneShareServer && phoneShareServer.listening) return;
    const webServer = http.createServer(createPhoneShareApp());
    await new Promise((resolve, reject) => {
        webServer.once('error', reject);
        webServer.listen(0, '0.0.0.0', resolve);
    });
    phoneShareServer = webServer;
    phoneSharePort = webServer.address().port;
}

async function startPhoneShare(files, folderName = null) {
    if (files.length === 0) {
        sendToRenderer('phone-share-error', 'Choose at least one readable file to share.');
        return;
    }
    const shareFiles = [];
    for (const file of files) {
        try {
            const stats = fs.statSync(file.absolutePath);
            if (stats.isFile()) shareFiles.push({ ...file, size: stats.size });
        } catch (error) {
            sendToRenderer('phone-share-error', `Could not prepare ${file.relativePath}: ${error.message}`);
        }
    }
    if (shareFiles.length === 0) {
        sendToRenderer('phone-share-error', 'None of the selected files could be read.');
        return;
    }

    let addresses = getLanAddresses();
    if (hostedNetwork) {
        for (let attempt = 0; attempt < 10; attempt += 1) {
            const hotspotAddress = addresses.find(entry =>
                entry.address === '192.168.137.1' || /local area connection/i.test(entry.interfaceName)
            );
            if (hotspotAddress) {
                addresses = [hotspotAddress, ...addresses.filter(entry => entry !== hotspotAddress)];
                break;
            }
            await new Promise(resolve => setTimeout(resolve, 300));
            addresses = getLanAddresses();
        }
        if (!addresses.some(entry =>
            entry.address === '192.168.137.1' || /local area connection/i.test(entry.interfaceName)
        )) {
            sendToRenderer('phone-share-error', 'Windows reported that the hotspot started, but its Wi-Fi address is unavailable. Use Windows Mobile hotspot settings and retry.');
            return;
        }
    }
    if (addresses.length === 0) {
        sendToRenderer('phone-share-error', 'No active Wi-Fi or hotspot IPv4 address was found. Connect to the hotspot and try again.');
        return;
    }

    try {
        await ensurePhoneShareServer();
        const token = randomBytes(24).toString('hex');
        const share = { token, files: shareFiles, folderName };
        phoneShares.clear();
        phoneShares.set(token, share);
        const url = `http://${addresses[0].address}:${phoneSharePort}/phone-share/${token}`;
        const qrDataUrl = await QRCode.toDataURL(url, { errorCorrectionLevel: 'M', margin: 2, width: 320 });
        sendToRenderer('phone-share-ready', {
            token,
            url,
            qrDataUrl,
            files: shareFiles.map(file => ({ name: file.relativePath, size: file.size })),
            folderName,
            hotspot: hostedNetwork || null
        });
    } catch (error) {
        sendToRenderer('phone-share-error', `Could not start the phone share: ${error.message}`);
    }
}

async function tryStartHotspot() {
    if (hostedNetwork) {
        sendToRenderer('hotspot-status', {
            ok: true,
            message: 'Windows hotspot is already running. Connect the phone to this Wi-Fi network before scanning the QR code.',
            ...hostedNetwork
        });
        return;
    }
    if (process.platform !== 'win32') {
        sendToRenderer('hotspot-status', {
            ok: false,
            message: 'Automatic hotspot setup is only available on Windows. Open your device hotspot settings manually.'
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
            message: 'Hotspot started. Connect the phone to this Wi-Fi network before scanning the QR code.',
            ...hostedNetwork
        });
    } catch (error) {
        hostedNetwork = null;
        sendToRenderer('hotspot-status', {
            ok: false,
            message: `Windows could not start its legacy hosted hotspot (${error.message}). Use Windows Settings > Network & internet > Mobile hotspot, then continue sharing over that Wi-Fi.`
        });
    }
}

async function stopPhoneShare(token) {
    phoneShares.delete(token);
    if (phoneShares.size > 0) return;
    if (phoneShareServer) {
        const serverToClose = phoneShareServer;
        serverToClose.closeAllConnections();
        phoneShareServer = null;
        phoneSharePort = null;
        await new Promise((resolve, reject) => {
            serverToClose.close(error => error ? reject(error) : resolve());
        });
    }
    if (hostedNetwork) {
        try {
            await execFileAsync('netsh', ['wlan', 'stop', 'hostednetwork'], {
                windowsHide: true,
                timeout: 15000
            });
        } catch (error) {
            sendToRenderer('hotspot-status', {
                ok: false,
                message: `Sharing ended, but Windows did not stop the hotspot: ${error.message}`
            });
        }
        hostedNetwork = null;
    }
}





//register and discover devices

bonjour.publish({
    name: devicename,
    type:"fileshare",
    port:PORT
});

bonjour.find({ type: "fileshare" }, (service) => {
    if (service.port === PORT){
        if (windowReady && win) {
            win.webContents.send('my-port', PORT, getLanIp(), devicename);
        }
        return;
    }

    const ip = (service.addresses || []).find(a => net.isIPv4(a));
    if (!ip) return;

    rememberDevice(ip, service.port, service.name);
});


//client side 
function connectclient(ip,port){
    const client = new net.Socket();

    client.connect(port ,ip,()=>{
        console.log("client connected",port,ip);
        client.write("client connected in server");
    });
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
            if (incoming.length < 4 + headerLength) return;

            try {
                metadata = JSON.parse(incoming.subarray(4, 4 + headerLength).toString());
            } catch (error) {
                socket.destroy();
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
                socket.end();
                return;
            }
            if (!Number.isSafeInteger(metadata.size) || metadata.size < 0 || typeof metadata.transferId !== 'string') {
                socket.destroy(new Error('Invalid file transfer metadata'));
                return;
            }
            headerParsed = true;
            fileHash = createHash('sha256');
            const transferId = metadata.transferId;
            transferState = incomingTransfers.get(transferId);
            const sourceIp = normalizeAddress(socket.remoteAddress);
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
                    peerIp: sourceIp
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


server.listen(PORT,'0.0.0.0');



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
                senderName: devicename,
                label: transferInfo.label,
                checksumVersion: 1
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
    sendToRenderer('transfer-start', {
        transferId,
        label: transferInfo.label,
        folderName,
        totalBytes,
        fileCount: files.length,
        direction: 'sent',
        peerName: peer ? peer.name : ip,
        peerIp: ip,
        files: files.map(file => ({
            relativePath: file.relativePath || path.basename(file.absolutePath),
            size: file.size,
            status: 'pending'
        }))
    });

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


ipcMain.on('sendtext',(event,text)=>{
    // console.log(text);
});


ipcMain.on('send-file',async (event,ip,port)=>{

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
            if (files.length > 0) startTransfer(ip, port, files);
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

ipcMain.on('send-folder', async (event, ip, port) => {
    if (!ip || !port) {
        win.webContents.send('transfer-error', 'Select a device before choosing a folder');
        return;
    }

    try {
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

ipcMain.on('phone-share-files', async () => {
    await tryStartHotspot();
    try {
        const result = await dialog.showOpenDialog({
            properties: ['openFile', 'multiSelections']
        });
        if (result.canceled) {
            await stopPhoneShare(null);
            sendToRenderer('phone-share-stopped');
            return;
        }
        const files = result.filePaths.map(absolutePath => ({
            absolutePath,
            relativePath: path.basename(absolutePath)
        }));
        await startPhoneShare(files);
    } catch (error) {
        sendToRenderer('phone-share-error', `Could not choose files: ${error.message}`);
    }
});

ipcMain.on('phone-share-folder', async () => {
    await tryStartHotspot();
    try {
        const result = await dialog.showOpenDialog({
            properties: ['openDirectory']
        });
        if (result.canceled || !result.filePaths[0]) {
            await stopPhoneShare(null);
            sendToRenderer('phone-share-stopped');
            return;
        }
        const folderPath = result.filePaths[0];
        await startPhoneShare(scanFolder(folderPath), path.basename(folderPath));
    } catch (error) {
        sendToRenderer('phone-share-error', `Could not choose the folder: ${error.message}`);
    }
});

ipcMain.on('phone-share-stop', async (event, token) => {
    try {
        await stopPhoneShare(token);
        sendToRenderer('phone-share-stopped');
    } catch (error) {
        sendToRenderer('phone-share-error', `Could not stop sharing: ${error.message}`);
    }
});

ipcMain.on('hotspot-start', () => {
    tryStartHotspot();
});

ipcMain.on('hotspot-open-settings', async () => {
    try {
        if (process.platform === 'win32') {
            await shell.openExternal('ms-settings:network-mobilehotspot');
        } else {
            await shell.openExternal('https://support.google.com/android/answer/9059108');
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

ipcMain.on('reload-please',(event)=>{
    bonjour.find({ type: "fileshare" }, (service) => {
        if (service.port === PORT) return;

        const ip = (service.addresses || []).find(a => net.isIPv4(a));
        if (!ip) {
            win.webContents.send("no-device-found");
            return;
        }

        rememberDevice(ip, service.port, service.name);
    });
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
        win.webContents.send('my-port', PORT, getLanIp(), devicename);

        // send buffered devices
        pendingDevices.forEach(d => {
            win.webContents.send("device-found", d.ip, d.port, d.name);
        });

        pendingDevices = [];
    });
}

app.on('before-quit', () => {
    if (phoneShareServer) {
        phoneShareServer.closeAllConnections();
        phoneShareServer.close();
    }
    if (hostedNetwork) {
        execFile('netsh', ['wlan', 'stop', 'hostednetwork'], { windowsHide: true }, error => {
            if (error) console.error(`Could not stop Windows hotspot on exit: ${error.message}`);
        });
    }
});

app.whenReady().then(()=>{
    createWindow();
})