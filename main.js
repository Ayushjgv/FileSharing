
const { app, BrowserWindow, ipcMain,dialog } = require('electron');
const dgram = require('dgram');
const WebSocket = require('ws');
const bonjour = require('bonjour')();
const net = require('net');
const fs = require('fs');
const path = require('path');
const { create } = require('domain');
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
    let totalsize = 0;
    let received = 0;
    let headerParsed = false;

    socket.on('data', (chunk) => {
        incoming = Buffer.concat([incoming, chunk]);

        if (!headerParsed) {
            if (incoming.length < 4) return;

            const headerLength = incoming.readUInt32BE(0);
            if (incoming.length < 4 + headerLength) return;

            let meta;
            try {
                meta = JSON.parse(incoming.subarray(4, 4 + headerLength).toString());
            } catch (error) {
                socket.destroy();
                return;
            }

            headerParsed = true;
            totalsize = meta.size;

            let destination;
            if (typeof meta.folderName === 'string' && meta.folderName) {
                const folderName = path.basename(meta.folderName).replace(/[^a-zA-Z0-9_. -]/g, '_');
                const safeRelativePath = (meta.relativePath || meta.name)
                    .replace(/\\/g, '/')
                    .split('/')
                    .filter(part => part && part !== '..' && part !== '.')
                    .join(path.sep);
                destination = path.join(process.cwd(), `received_${folderName}`, safeRelativePath);
                fs.mkdirSync(path.dirname(destination), { recursive: true });
            } else {
                destination = path.join(process.cwd(), "received_" + path.basename(meta.name));
            }

            filestream = fs.createWriteStream(destination);

            win.webContents.send('history', {
                name: meta.folderName ? `${meta.folderName}/${meta.relativePath || meta.name}` : meta.name,
                size: meta.size
            });
            incoming = incoming.subarray(4 + headerLength);
        }

        if (headerParsed && incoming.length > 0) {
            filestream.write(incoming);
            received += incoming.length;
            win.webContents.send('progress', totalsize ? (received / totalsize) * 100 : 0);
            incoming = Buffer.alloc(0);
        }
    });

    socket.on('end', () => {
        if (filestream) {
            filestream.end();
            win.webContents.send('transfer-complete');
        }
    });

    socket.on('error', (error) => {
        win.webContents.send('transfer-error', `Transfer error: ${error.message}`);
    });
});


server.listen(PORT,'0.0.0.0');



//sendfile

function sendfile(ip, port, filepath, totalsize, folderInfo = null) {
    const client = new net.Socket();
    client.setNoDelay(true);

    client.setTimeout(10000);
    client.on('timeout', () => {
        client.destroy(new Error('Connection timed out'));
    });

    client.connect(port, ip, () => {
        const metadata = Buffer.from(JSON.stringify({
            name: path.basename(filepath),
            size: totalsize,
            folderName: folderInfo ? folderInfo.folderName : null,
            relativePath: folderInfo ? folderInfo.relativePath : null
        }));
        const header = Buffer.alloc(4);
        header.writeUInt32BE(metadata.length);

        client.write(header);
        client.write(metadata);

        const readStream = fs.createReadStream(filepath, { highWaterMark: 1024 * 1024 * 8 });
        readStream.on('error', error => client.destroy(error));
        readStream.on('end', () => client.end());
        readStream.pipe(client, { end: false });

        win.webContents.send('progress', 0);
    });

    client.on('error', (error) => {
        win.webContents.send('transfer-error', `Could not connect: ${error.message}`);
    });
}


//ipc handle things


ipcMain.on('sendtext',(event,text)=>{
    // console.log(text);
});


ipcMain.on('send-file',async (event,ip,port)=>{

    const result = await dialog.showOpenDialog({
        properties: ['openFile','multiSelections'],
    });
    
    let stats;

    // console.log(result.filePaths);

    if (!result.canceled) {
        const FilePath = result.filePaths[0];
        stats = fs.statSync(FilePath);
        totalsize=stats.size;

        result.filePaths.forEach((filePath)=>{
            stats = fs.statSync(filePath);
            totalsize=stats.size;
            const filename = path.basename(filePath);
            console.log(filename);
            win.webContents.send('history', {
                name: filename,
                size:totalsize
            });

            sendfile(ip, port, filePath,totalsize);
        });

        // sendfile(ip, port, filePath,totalsize);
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
    pending.files
        .filter(file => selected.has(file.relativePath))
        .forEach(file => {
            sendfile(pending.ip, pending.port, file.absolutePath, file.size, {
                folderName: pending.folderName,
                relativePath: file.relativePath
            });
        });

    pendingFolders.delete(previewId);
});

ipcMain.on('dropped-files', (event, filepaths, ip, port) => {
    filepaths.forEach((filePath) => {
        const stats = fs.statSync(filePath);
        if (stats.isDirectory()) {
            previewFolder(ip, port, filePath);
            return;
        }

        sendfile(ip, port, filePath, stats.size);
    });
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