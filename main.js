
const { app, BrowserWindow, ipcMain,dialog } = require('electron');
const dgram = require('dgram');
const WebSocket = require('ws');
const bonjour = require('bonjour')();
const net = require('net');
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const dns = require('dns').promises;
const PORT = process.env.PORT || (5000 + Math.floor(Math.random() * 1000));
const os=require('os');

const devicename = os.hostname();

function getLanIp() {
    const interfaces = os.networkInterfaces();
    for (const entries of Object.values(interfaces)) {
        for (const entry of entries || []) {
            if (entry.family === 'IPv4' && !entry.internal) return entry.address;
        }
    }
    return '127.0.0.1';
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
            headerParsed = true;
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
            const chunkToWrite = incoming;
            fileReceivedBytes += chunkToWrite.length;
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
            incoming = Buffer.alloc(0);
        }
    });

    socket.on('end', () => {
        if (!filestream || fileSettled) return;
        if (fileReceivedBytes !== Number(metadata.size)) {
            filestream.destroy(new Error(`Expected ${metadata.size} bytes but received ${fileReceivedBytes}`));
            return;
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

    return new Promise((resolve, reject) => {
        let response = Buffer.alloc(0);
        let readStream;
        let settled = false;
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
                label: transferInfo.label
            }));
            const header = Buffer.alloc(4);
            header.writeUInt32BE(metadata.length);

            client.cork();
            client.write(header);
            client.write(metadata);
            client.uncork();

            readStream = fs.createReadStream(filepath, { highWaterMark: 1024 * 1024 });
            readStream.on('data', chunk => {
                transferInfo.progress.sentBytes += chunk.length;
                sendToRenderer('transfer-progress', {
                    transferId: transferInfo.transferId,
                    transferredBytes: transferInfo.progress.sentBytes,
                    totalBytes: transferInfo.totalBytes
                });
            });
            readStream.on('error', fail);
            readStream.on('end', () => {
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




app.whenReady().then(()=>{
    createWindow();
})