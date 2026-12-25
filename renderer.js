const { ipcRenderer, webUtils } = require("electron");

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
const sendFolder = document.getElementById("sendFolder");
const folderModal = document.getElementById("folderModal");
const folderModalTitle = document.getElementById("folderModalTitle");
const folderTree = document.getElementById("folderTree");
const folderFileCount = document.getElementById("folderFileCount");
const selectAllFiles = document.getElementById("selectAllFiles");
const closeFolderModal = document.getElementById("closeFolderModal");
const cancelFolder = document.getElementById("cancelFolder");
const sendSelectedFolder = document.getElementById("sendSelectedFolder");

let devices = [];
let discoveredIP = null;
let discoveredPort = null;
let historyItems = 0;
let currentFolderPreview = null;
let activeTransferId = null;
const transferHistory = new Map();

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

sendFolder.addEventListener("click", () => {
    if (!discoveredIP) {
        status.textContent = "Select a device first";
        return;
    }
    ipcRenderer.send("send-folder", discoveredIP, discoveredPort);
});

send.addEventListener("click", () => {
    if (!discoveredIP) {
        status.textContent = "Select a device first";
        return;
    }
    ipcRenderer.send("send-file", discoveredIP, discoveredPort);
});

function closeFolderPicker() {
    folderModal.classList.remove("open");
    folderModal.setAttribute("aria-hidden", "true");
}

function formatFileSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

function addTransferHistory(transfer) {
    if (transferHistory.has(transfer.transferId)) return transferHistory.get(transfer.transferId);

    const isFolder = Boolean(transfer.folderName);
    const item = document.createElement("article");
    item.className = "history-item";

    const header = document.createElement(isFolder ? "button" : "div");
    header.className = isFolder ? "history-item-header folder-history-toggle" : "history-item-header";
    if (isFolder) {
        header.type = "button";
        header.setAttribute("aria-expanded", "false");
    }

    const icon = document.createElement("div");
    icon.className = "history-item-icon";
    icon.textContent = isFolder ? "▰" : "✓";

    const copy = document.createElement("div");
    copy.className = "history-item-copy";
    const name = document.createElement("strong");
    name.textContent = transfer.label;
    const summary = document.createElement("span");
    summary.textContent = isFolder
        ? `${transfer.files ? transfer.files.length : 0} files · ${formatFileSize(transfer.totalBytes)}`
        : formatFileSize(transfer.totalBytes);
    copy.append(name, summary);
    header.append(icon, copy);
    item.appendChild(header);

    const files = document.createElement("div");
    files.className = "history-files";
    if (isFolder) {
        header.addEventListener("click", () => {
            const expanded = item.classList.toggle("expanded");
            header.setAttribute("aria-expanded", String(expanded));
        });
        item.appendChild(files);
    }
    historyList.prepend(item);

    const record = { item, header, summary, files, transfer, listedFiles: new Set() };
    transferHistory.set(transfer.transferId, record);
    historyItems += 1;
    historyCount.textContent = String(historyItems);

    (transfer.files || []).forEach(file => addTransferFile(transfer.transferId, file));
    return record;
}

function addTransferFile(transferId, file) {
    const record = transferHistory.get(transferId);
    if (!record || record.listedFiles.has(file.relativePath)) return;
    record.listedFiles.add(file.relativePath);

    if (!record.transfer.folderName) {
        record.summary.textContent = formatFileSize(file.size);
        return;
    }

    const row = document.createElement("div");
    row.className = "history-file";
    const fileName = document.createElement("span");
    fileName.textContent = file.relativePath;
    const fileSize = document.createElement("span");
    fileSize.textContent = formatFileSize(file.size);
    row.append(fileName, fileSize);
    record.files.appendChild(row);
    record.summary.textContent = `${record.listedFiles.size} files · ${formatFileSize(record.transfer.totalBytes)}`;
}

ipcRenderer.on("transfer-start", (event, transfer) => {
    const empty = historyList.querySelector(".empty-history");
    if (empty) empty.remove();
    addTransferHistory(transfer);
    activeTransferId = transfer.transferId;
    progress.value = 0;
    status.textContent = `Preparing ${transfer.label}…`;
});

ipcRenderer.on("transfer-file", (event, file) => {
    addTransferFile(file.transferId, file);
});

ipcRenderer.on("transfer-progress", (event, update) => {
    if (activeTransferId !== update.transferId) return;
    progress.value = update.totalBytes
        ? Math.min(100, (update.transferredBytes / update.totalBytes) * 100)
        : 0;
    status.textContent = `Sending: ${Math.floor(progress.value)}%`;
});

ipcRenderer.on("transfer-complete", (event, transferId) => {
    if (activeTransferId !== transferId) return;
    progress.value = 100;
    status.textContent = "Transfer complete";
    setTimeout(() => {
        if (activeTransferId === transferId) progress.value = 0;
    }, 1400);
});

ipcRenderer.on("transfer-error", (event, message) => {
    status.textContent = message;
});

function buildFolderNode(container, name, node) {
    const folder = document.createElement("div");
    folder.className = "tree-folder";

    const header = document.createElement("div");
    header.className = "tree-folder-header";
    const folderCheck = document.createElement("input");
    folderCheck.type = "checkbox";
    folderCheck.checked = true;
    folderCheck.className = "folder-checkbox";

    const folderName = document.createElement("span");
    folderName.textContent = name || "Root";
    header.append(folderCheck, folderName);

    const children = document.createElement("div");
    children.className = "tree-children";

    for (const [childName, childNode] of Object.entries(node.children || {}).sort()) {
        buildFolderNode(children, childName, childNode);
    }

    for (const file of (node.files || []).sort((a, b) => a.relativePath.localeCompare(b.relativePath))) {
        const row = document.createElement("div");
        row.className = "tree-file";
        const label = document.createElement("label");
        const check = document.createElement("input");
        check.type = "checkbox";
        check.checked = true;
        check.className = "file-checkbox";
        check.dataset.relativePath = file.relativePath;
        const text = document.createElement("span");
        text.textContent = `${file.relativePath.split('/').pop()} — ${formatFileSize(file.size)}`;
        label.append(check, text);
        row.appendChild(label);
        children.appendChild(row);
    }

    folderCheck.addEventListener("change", () => {
        children.querySelectorAll("input[type='checkbox']").forEach(check => {
            check.checked = folderCheck.checked;
            check.indeterminate = false;
        });
        syncSelectAll();
    });

    children.querySelectorAll(".file-checkbox").forEach(check => {
        check.addEventListener("change", () => updateFolderCheckboxes(folder));
    });

    folder.append(header, children);
    container.appendChild(folder);
}

function updateFolderCheckboxes(folderElement) {
    const folderChecks = Array.from(folderElement.querySelectorAll(".folder-checkbox"));
    const fileChecks = Array.from(folderElement.querySelectorAll(".file-checkbox"));
    const checkedCount = fileChecks.filter(check => check.checked).length;

    for (const folderCheck of folderChecks) {
        const directChildren = folderCheck.parentElement.nextElementSibling;
        if (!directChildren) continue;
        const nestedFiles = Array.from(directChildren.querySelectorAll(".file-checkbox"));
        const nestedChecked = nestedFiles.filter(check => check.checked).length;
        folderCheck.checked = nestedChecked === nestedFiles.length && nestedFiles.length > 0;
        folderCheck.indeterminate = nestedChecked > 0 && nestedChecked < nestedFiles.length;
    }

    syncSelectAll();
    void checkedCount;
}

function syncSelectAll() {
    const fileChecks = Array.from(folderTree.querySelectorAll(".file-checkbox"));
    const checkedCount = fileChecks.filter(check => check.checked).length;
    selectAllFiles.checked = checkedCount === fileChecks.length && fileChecks.length > 0;
    selectAllFiles.indeterminate = checkedCount > 0 && checkedCount < fileChecks.length;
    folderFileCount.textContent = `${checkedCount} of ${fileChecks.length} files selected`;
}

ipcRenderer.on("folder-preview", (event, preview) => {
    currentFolderPreview = preview;
    folderModalTitle.textContent = preview.folderName;
    folderTree.innerHTML = "";

    const root = { children: {}, files: [] };
    for (const file of preview.files) {
        const parts = file.relativePath.split('/');
        let node = root;
        for (const part of parts.slice(0, -1)) {
            node.children[part] ||= { children: {}, files: [] };
            node = node.children[part];
        }
        node.files.push(file);
    }

    for (const [name, node] of Object.entries(root.children).sort()) {
        buildFolderNode(folderTree, name, node);
    }
    for (const file of root.files) {
        const row = document.createElement("div");
        row.className = "tree-file";
        const label = document.createElement("label");
        const check = document.createElement("input");
        check.type = "checkbox";
        check.checked = true;
        check.className = "file-checkbox";
        check.dataset.relativePath = file.relativePath;
        const text = document.createElement("span");
        text.textContent = `${file.relativePath} — ${formatFileSize(file.size)}`;
        label.append(check, text);
        row.appendChild(label);
        folderTree.appendChild(row);
    }

    folderTree.querySelectorAll(".file-checkbox").forEach(check => {
        check.addEventListener("change", syncSelectAll);
    });

    selectAllFiles.checked = true;
    selectAllFiles.indeterminate = false;
    syncSelectAll();
    folderModal.classList.add("open");
    folderModal.setAttribute("aria-hidden", "false");
});

selectAllFiles.addEventListener("change", () => {
    folderTree.querySelectorAll(".file-checkbox").forEach(check => {
        check.checked = selectAllFiles.checked;
    });
    folderTree.querySelectorAll(".folder-checkbox").forEach(check => {
        check.checked = selectAllFiles.checked;
        check.indeterminate = false;
    });
    syncSelectAll();
});

sendSelectedFolder.addEventListener("click", () => {
    if (!currentFolderPreview) return;
    const selectedRelativePaths = Array.from(folderTree.querySelectorAll(".file-checkbox:checked"))
        .map(check => check.dataset.relativePath);

    if (selectedRelativePaths.length === 0) {
        status.textContent = "Select at least one file";
        return;
    }

    ipcRenderer.send("send-folder-confirm", currentFolderPreview.previewId, selectedRelativePaths);
    status.textContent = `Sending ${selectedRelativePaths.length} selected files…`;
    closeFolderPicker();
});

closeFolderModal.addEventListener("click", closeFolderPicker);
cancelFolder.addEventListener("click", closeFolderPicker);
folderModal.addEventListener("click", event => {
    if (event.target === folderModal) closeFolderPicker();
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

    const filePaths = Array.from(event.dataTransfer.files)
        .map(file => webUtils.getPathForFile(file))
        .filter(Boolean);
    if (filePaths.length > 0) ipcRenderer.send("dropped-files", filePaths, discoveredIP, discoveredPort);
});

window.addEventListener("dragover", event => event.preventDefault());
window.addEventListener("drop", event => event.preventDefault());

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

renderDevices();
