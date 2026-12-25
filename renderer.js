const { ipcRenderer } = require("electron");

const progress = document.getElementById("progress");
const status = document.getElementById("status");
const send = document.getElementById("send");
const deviceList = document.getElementById("deviceList");
const deviceCount = document.getElementById("deviceCount");
const dropArea = document.getElementById("drop-area");
const reload = document.getElementById("reload");
const portElement = document.getElementById("port");
const historyList = document.getElementById("historyList");
const historyCount = document.getElementById("historyCount");
const manualIp = document.getElementById("manualIp");
const manualPort = document.getElementById("manualPort");
const connectManual = document.getElementById("connectManual");

let devices = [];
let discoveredIP = null;
let discoveredPort = null;
let historyItems = 0;

ipcRenderer.on("my-port", (event, localPort, localIp) => {
    portElement.textContent = `${localIp}:${localPort}`;
});

ipcRenderer.on("device-found", (event, ip, port) => {
    const exists = devices.some(device => device.ip === ip && device.port === port);
    if (!exists) {
        devices.push({ ip, port });
        renderDevices();
    }
});

function selectDevice(ip, port) {
    discoveredIP = ip;
    discoveredPort = port;
    status.textContent = `${ip}:${port}`;
    renderDevices();
}

function renderDevices() {
    deviceList.innerHTML = "";
    deviceCount.textContent = `${devices.length} found`;

    if (devices.length === 0) {
        deviceList.innerHTML = '<li class="empty-devices">No devices found. Try manual connection.</li>';
        return;
    }

    devices.forEach((device) => {
        const li = document.createElement("li");
        li.className = "device-item";
        if (device.ip === discoveredIP && device.port === discoveredPort) li.classList.add("selected");

        const avatar = document.createElement("div");
        avatar.className = "device-avatar";
        avatar.textContent = "D";

        const copy = document.createElement("div");
        copy.className = "device-copy";
        const name = document.createElement("strong");
        name.textContent = `${device.ip}:${device.port}`;
        const detail = document.createElement("span");
        detail.textContent = device.manual ? "Manually connected" : "Local device";
        copy.append(name, detail);

        li.append(avatar, copy);
        li.onclick = () => selectDevice(device.ip, device.port);
        deviceList.appendChild(li);
    });
}

send.addEventListener("click", () => {
    if (!discoveredIP) {
        status.textContent = "Select a device first";
        return;
    }
    ipcRenderer.send("send-file", discoveredIP, discoveredPort);
});

ipcRenderer.on("progress", (event, value) => {
    progress.value = Math.min(100, Math.max(0, value));
    status.textContent = `Transfer progress: ${Math.round(progress.value)}%`;
});

ipcRenderer.on("transfer-complete", () => {
    progress.value = 100;
    status.textContent = "Transfer complete";
    setTimeout(() => { progress.value = 0; }, 1200);
});

ipcRenderer.on("transfer-error", (event, message) => {
    status.textContent = message;
});

dropArea.addEventListener("dragover", (event) => {
    event.preventDefault();
    dropArea.classList.add("dragging");
});
dropArea.addEventListener("dragleave", () => dropArea.classList.remove("dragging"));
dropArea.addEventListener("drop", (event) => {
    event.preventDefault();
    dropArea.classList.remove("dragging");

    if (!discoveredIP) {
        status.textContent = "Select a device first";
        return;
    }

    const filePaths = Array.from(event.dataTransfer.files).map(file => file.path).filter(Boolean);
    if (filePaths.length > 0) ipcRenderer.send("dropped-files", filePaths, discoveredIP, discoveredPort);
});

dropArea.addEventListener("click", () => {
    if (!discoveredIP) status.textContent = "Select a device first";
    else ipcRenderer.send("send-file", discoveredIP, discoveredPort);
});

reload.addEventListener("click", () => {
    devices = [];
    discoveredIP = null;
    discoveredPort = null;
    status.textContent = "Scanning the network…";
    renderDevices();
    ipcRenderer.send("reload-please");
});

ipcRenderer.on("no-device-found", () => {
    devices = [];
    renderDevices();
    status.textContent = "No devices found";
});

connectManual.addEventListener("click", () => {
    const ip = manualIp.value.trim();
    const port = Number(manualPort.value);
    if (!ip || !port) {
        status.textContent = "Enter an IP address and port";
        return;
    }
    status.textContent = "Checking connection…";
    ipcRenderer.send("connect-manual", ip, port);
});

manualPort.addEventListener("keydown", event => {
    if (event.key === "Enter") connectManual.click();
});
manualIp.addEventListener("keydown", event => {
    if (event.key === "Enter") connectManual.click();
});

ipcRenderer.on("manual-device", (event, ip, port) => {
    const device = { ip, port, manual: true };
    if (!devices.some(item => item.ip === ip && item.port === port)) devices.push(device);
    selectDevice(ip, port);
});

ipcRenderer.on("manual-device-error", (event, message) => {
    status.textContent = message;
});

ipcRenderer.on("history", (event, file) => {
    const empty = historyList.querySelector(".empty-history");
    if (empty) empty.remove();

    const item = document.createElement("div");
    item.className = "history-item";

    const icon = document.createElement("div");
    icon.className = "history-item-icon";
    icon.textContent = "✓";

    const copy = document.createElement("div");
    copy.className = "history-item-copy";
    const name = document.createElement("strong");
    name.textContent = file.name;
    const size = document.createElement("span");
    size.textContent = `${(file.size / 1024).toFixed(2)} KB`;
    copy.append(name, size);
    item.append(icon, copy);
    historyList.prepend(item);

    historyItems += 1;
    historyCount.textContent = String(historyItems);
});

renderDevices();
