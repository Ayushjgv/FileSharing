
const { app, BrowserWindow, ipcMain,dialog } = require('electron');
const dgram = require('dgram');
const WebSocket = require('ws');
const bonjour = require('bonjour')();
const net = require('net');
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const PORT = process.env.PORT || (5000 + Math.floor(Math.random() * 1000));
const os=require('os');

const devicename= os.hostname();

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
let received=0;
let totalsize;

//buffer pending devices


let pendingDevices = [];
let windowReady = false;
let pendingFolders = new Map();
let folderPreviewCounter = 0;
const incomingTransfers = new Map();





//register and discover devices

bonjour.publish({
    name:devicename+Date.now(),
    type:"fileshare",
    port:PORT
});

bonjour.find({ type: "fileshare" }, (service) => {
    if (service.port === PORT){
        if (windowReady && win) {
            win.webContents.send('my-port', PORT, getLanIp());
        }
        return;
    }

    const ip = (service.addresses || []).find(a => net.isIPv4(a));
    if (!ip) return;

    const device = { ip, port: service.port };

    if (windowReady && win) {
        win.webContents.send("device-found", device.ip, device.port);
    } else {
        pendingDevices.push(device); // buffer it
    }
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

    socket.on('data', (chunk) => {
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

            headerParsed = true;
            let destination;
            if (typeof metadata.folderName === 'string' && metadata.folderName) {
                const folderName = path.basename(metadata.folderName).replace(/[^a-zA-Z0-9_. -]/g, '_');
                const safeRelativePath = (metadata.relativePath || metadata.name)
                    .replace(/\\/g, '/')
                    .split('/')
                    .filter(part => part && part !== '..' && part !== '.' && !part.includes(':'))
                    .join(path.sep);
                destination = path.join(process.cwd(), `received_${folderName}`, safeRelativePath);
                fs.mkdirSync(path.dirname(destination), { recursive: true });
            } else {
                destination = path.join(process.cwd(), "received_" + path.basename(metadata.name));
            }

            filestream = fs.createWriteStream(destination);
            filestream.once('error', error => {
                win.webContents.send('transfer-error', `Could not save received file: ${error.message}`);
                socket.destroy();
            });
            const transferId = metadata.transferId;
            transferState = incomingTransfers.get(transferId);
            if (!transferState) {
                transferState = {
                    totalBytes: metadata.totalBytes || metadata.size,
                    receivedBytes: 0,
                    fileCount: metadata.fileCount || 1,
                    completedFiles: 0
                };
                incomingTransfers.set(transferId, transferState);
                win.webContents.send('transfer-start', {
                    transferId,
                    label: metadata.folderName || metadata.name,
                    folderName: metadata.folderName || null,
                    totalBytes: transferState.totalBytes,
                    files: null
                });
            }
            win.webContents.send('transfer-file', {
                transferId,
                relativePath: metadata.relativePath || metadata.name,
                size: metadata.size
            });
            filestream.once('finish', () => {
                transferState.completedFiles += 1;
                if (transferState.completedFiles === transferState.fileCount) {
                    win.webContents.send('transfer-complete', transferId);
                    incomingTransfers.delete(transferId);
                }
            });
            incoming = incoming.subarray(4 + headerLength);
        }

        if (headerParsed && incoming.length > 0) {
            filestream.write(incoming);
            transferState.receivedBytes += incoming.length;
            win.webContents.send('transfer-progress', {
                transferId: metadata.transferId,
                transferredBytes: transferState.receivedBytes,
                totalBytes: transferState.totalBytes
            });
            incoming = Buffer.alloc(0);
        }
    });

    socket.on('end', () => {
        if (filestream) filestream.end();
    });

    socket.on('error', (error) => {
        win.webContents.send('transfer-error', `Transfer error: ${error.message}`);
    });

});


server.listen(PORT,'0.0.0.0');



//sendfile

function sendfile(ip, port, filepath, totalsize, transferInfo) {
    const client = new net.Socket();
    client.setNoDelay(true);

    return new Promise((resolve, reject) => {
        let transferredBytes = 0;
        let streamEnded = false;

        client.connect(port, ip, () => {
            const metadata = Buffer.from(JSON.stringify({
                name: path.basename(filepath),
                size: totalsize,
                transferId: transferInfo.transferId,
                totalBytes: transferInfo.totalBytes,
                fileCount: transferInfo.fileCount,
                folderName: transferInfo.folderName,
                relativePath: transferInfo.relativePath
            }));
            const header = Buffer.alloc(4);
            header.writeUInt32BE(metadata.length);

            client.write(header);
            client.write(metadata);

            const readStream = fs.createReadStream(filepath, { highWaterMark: 1024 * 1024 });
            readStream.on('data', chunk => {
                transferredBytes += chunk.length;
                win.webContents.send('transfer-progress', {
                    transferId: transferInfo.transferId,
                    transferredBytes: transferInfo.completedBytes + transferredBytes,
                    totalBytes: transferInfo.totalBytes
                });
            });
            readStream.on('error', error => client.destroy(error));
            readStream.on('end', () => {
                streamEnded = true;
                client.end();
            });
            readStream.pipe(client, { end: false });
        });

        client.on('close', () => {
            if (streamEnded) resolve();
            else reject(new Error('Connection closed before file transfer completed'));
        });

        client.on('error', reject);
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
        completedBytes: 0
    };

    win.webContents.send('transfer-start', {
        transferId,
        label: folderName || (files.length === 1 ? path.basename(files[0].absolutePath) : `${files.length} files`),
        folderName,
        totalBytes,
        files: files.map(file => ({
            relativePath: file.relativePath || path.basename(file.absolutePath),
            size: file.size
        }))
    });

    try {
        for (const file of files) {
            await sendfile(ip, port, file.absolutePath, file.size, {
                ...transferInfo,
                relativePath: file.relativePath || path.basename(file.absolutePath)
            });
            transferInfo.completedBytes += file.size;
        }
        win.webContents.send('transfer-complete', transferId);
    } catch (error) {
        win.webContents.send('transfer-error', `Transfer failed: ${error.message}`);
    }
}


//ipc handle things


ipcMain.on('sendtext',(event,text)=>{
    // console.log(text);
});


ipcMain.on('send-file',async (event,ip,port)=>{

    const result = await dialog.showOpenDialog({
        properties: ['openFile','multiSelections'],
    });
    
    if (!result.canceled) {
        const files = result.filePaths.map(filePath => ({
            absolutePath: filePath,
            relativePath: path.basename(filePath),
            size: fs.statSync(filePath).size
        }));
        startTransfer(ip, port, files);
    }
});


function scanFolder(folderPath) {
    const files = [];

    function walk(currentPath, relativeDirectory) {
        for (const entry of fs.readdirSync(currentPath, { withFileTypes: true })) {
            const absolutePath = path.join(currentPath, entry.name);
            const relativePath = relativeDirectory
                ? path.join(relativeDirectory, entry.name)
                : entry.name;

            if (entry.isDirectory()) {
                walk(absolutePath, relativePath);
            } else if (entry.isFile()) {
                files.push({
                    absolutePath,
                    relativePath: relativePath.split(path.sep).join('/'),
                    size: fs.statSync(absolutePath).size
                });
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

    const result = await dialog.showOpenDialog({
        properties: ['openDirectory']
    });

    if (!result.canceled && result.filePaths[0]) {
        previewFolder(ip, port, result.filePaths[0]);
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

    probe.connect(port, ip, () => {
        probe.destroy();
        win.webContents.send('manual-device', ip, port);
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

        const device = { ip, port: service.port };

        if (windowReady && win) {
            win.webContents.send("device-found", device.ip, device.port);
        } else {
            pendingDevices.push(device);
        }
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
        win.webContents.send('my-port', PORT, getLanIp());

        // send buffered devices
        pendingDevices.forEach(d => {
            win.webContents.send("device-found", d.ip, d.port);
        });

        pendingDevices = [];
    });
}




app.whenReady().then(()=>{
    createWindow();
})