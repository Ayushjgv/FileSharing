
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const bonjour = require('bonjour')();
const net = require('net');
const tls = require('tls');
const fs = require('fs');
const path = require('path');
const { randomUUID, randomBytes } = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const os = require('os');
const execFileAsync = promisify(execFile);
const { discoverLocalDevices, probeLocalDevice } = require('./services/local-discovery');
const { createTcpTransferHandler, sendFileChunks } = require('./services/tcp-transfer');
const { loadOrCreateTlsCredentials } = require('./services/tls-credentials');

const requestedPort = Number(process.env.PORT || 47652);
if (!Number.isInteger(requestedPort) || requestedPort < 1 || requestedPort > 65535) {
    throw new Error('PORT must be a valid TCP port between 1 and 65535');
}
let PORT = requestedPort;
const deviceName = os.hostname();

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
const pendingFolders = new Map();
let folderPreviewCounter = 0;
const knownDevices = new Map();
let hostedNetwork;
let localServiceBrowser;

function sendToRenderer(channel, ...args) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(channel, ...args);
    }
}

function rememberDevice(address, devicePort, name) {
    const device = { ip: address, port: devicePort, name: name || address };
    const key = `${address}:${devicePort}`;
    const previous = knownDevices.get(key);
    if (previous && previous.name === device.name) return;
    knownDevices.set(key, device);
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

let server;

function scanLocalDevices() {
    if (localServiceBrowser) return;
    localServiceBrowser = bonjour.find({ type: 'fileshare' }, service => {
        if (service.port === PORT) return;

        const sameComputer = String(service.name || '').startsWith(`${deviceName} - FileSharing`);
        const address = sameComputer
            ? '127.0.0.1'
            : (service.addresses || []).find(candidate => net.isIPv4(candidate));
        if (!address) return;

        rememberDevice(address, service.port, service.name);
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
                `${peer.name} - FileSharing ${peer.port}`
            );
        }
    } catch (error) {
        sendToRenderer('transfer-error', `Could not scan the local network: ${error.message}`);
    } finally {
        sendToRenderer('local-scan-complete');
    }
}

async function startTransferServer() {
    try {
        const credentials = await loadOrCreateTlsCredentials(app.getPath('userData'), deviceName);
        server = tls.createServer({
            ...credentials,
            minVersion: 'TLSv1.2',
            allowHalfOpen: true
        }, createTcpTransferHandler({
            deviceName,
            getPort: () => PORT,
            destinationRoot: process.cwd(),
            onEvent: (channel, payload) => sendToRenderer(channel, payload)
        }));
    } catch (error) {
        sendToRenderer('transfer-error', `Could not initialize TLS for file transfers: ${error.message}`);
        return;
    }

    const handleListenError = error => {
        if (error.code === 'EADDRINUSE' && !process.env.PORT && requestedPort !== 0) {
            PORT = 0;
            void startTransferServer();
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

async function startTransfer(ip, port, files, folderName = null) {
    if (files.length === 0) {
        sendToRenderer('transfer-error', 'The selected folder contains no files');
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
        senderName: deviceName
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
        network: 'local',
        files: files.map(file => ({
            relativePath: file.relativePath || path.basename(file.absolutePath),
            size: file.size,
            status: 'pending'
        }))
    });

    let sentBytes = 0;
    let failedCount = 0;
    let nextFile = 0;
    async function transferNextFile() {
        while (nextFile < files.length) {
            const file = files[nextFile++];
            const relativePath = file.relativePath || path.basename(file.absolutePath);
            try {
                await sendFileChunks(ip, port, { ...file, relativePath }, transferInfo, bytesSent => {
                    sentBytes += bytesSent;
                    sendToRenderer('transfer-progress', {
                        transferId,
                        transferredBytes: sentBytes,
                        totalBytes
                    });
                });
                sendToRenderer('transfer-file-result', { transferId, relativePath, status: 'success' });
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

    await Promise.all(Array.from({ length: Math.min(4, files.length) }, transferNextFile));
    sendToRenderer('transfer-complete', { transferId, failedCount, fileCount: files.length });
}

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
                if (peerName) knownDevices.set(`${ip}:${port}`, { ip, port, name: peerName });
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
        if (peerName) knownDevices.set(`${ip}:${port}`, { ip, port, name: peerName });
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


ipcMain.on('connect-manual', async (event, ip, requestedPort) => {
    const port = Number(requestedPort);
    if (!net.isIPv4(ip) || !Number.isInteger(port) || port < 1 || port > 65535) {
        sendToRenderer('manual-device-error', 'Enter a valid IPv4 address and port');
        return;
    }

    try {
        const peer = await probeLocalDevice(ip, port, 2500);
        if (!peer) {
            sendToRenderer('manual-device-error', `No FileSharing app responded at ${ip}:${port}`);
            return;
        }
        knownDevices.set(`${peer.ip}:${peer.port}`, peer);
        sendToRenderer('manual-device', peer.ip, peer.port, peer.name);
    } catch (error) {
        sendToRenderer('manual-device-error', `Could not check ${ip}:${port}: ${error.message}`);
    }
});

ipcMain.on('reload-please', () => {
    for (const device of knownDevices.values()) {
        sendToRenderer('device-found', device.ip, device.port, device.name);
    }
    scanLocalNetwork();
});







const createWindow =()=>{
    win = new BrowserWindow({
        width:950,
        height:700,
        minWidth:760,
        minHeight:620,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false
        }
    });

    win.loadFile('index.html');

    win.webContents.on('did-finish-load', () => {
        windowReady = true;
        win.webContents.send('my-port', PORT, getLanIp(), deviceName);

        pendingDevices.forEach(device => win.webContents.send(
            'device-found',
            device.ip,
            device.port,
            device.name
        ));

        pendingDevices = [];
    });
}

app.on('before-quit', () => {
    if (server && server.listening) server.close();
    bonjour.destroy();
    if (hostedNetwork) {
        execFile('netsh', ['wlan', 'stop', 'hostednetwork'], { windowsHide: true }, error => {
            if (error) console.error(`Could not stop Windows hotspot on exit: ${error.message}`);
        });
    }
});

app.whenReady().then(() => {
    createWindow();
    void startTransferServer();
});