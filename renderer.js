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
const viewLogs = document.getElementById("viewLogs");
const transferLogsModal = document.getElementById("transferLogsModal");
const transferLogsList = document.getElementById("transferLogsList");
const closeLogsModal = document.getElementById("closeLogsModal");
const openHotspot = document.getElementById("openHotspot");
const hotspotModal = document.getElementById("hotspotModal");
const closeHotspot = document.getElementById("closeHotspot");
const hotspotStatus = document.getElementById("hotspotStatus");
const hotspotCredentials = document.getElementById("hotspotCredentials");
const startHotspot = document.getElementById("startHotspot");
const openWifiSettings = document.getElementById("openWifiSettings");
const openMobileHotspotSettings = document.getElementById("openMobileHotspotSettings");
const hotspotAddressBox = document.getElementById("hotspotAddressBox");
const hotspotAddress = document.getElementById("hotspotAddress");
const internetRecipient = document.getElementById("internetRecipient");
const internetSearch = document.getElementById("internetSearch");
const internetDirectoryState = document.getElementById("internetDirectoryState");
const internetDirectoryTitle = document.getElementById("internetDirectoryTitle");
const internetDirectoryMessage = document.getElementById("internetDirectoryMessage");
const internetPeerResults = document.getElementById("internetPeerResults");
const internetSelectedPeer = document.getElementById("internetSelectedPeer");
const internetSelectedName = document.getElementById("internetSelectedName");
const internetSelectedAddress = document.getElementById("internetSelectedAddress");
const internetSendFiles = document.getElementById("internetSendFiles");
const internetSendFolder = document.getElementById("internetSendFolder");
const internetHandle = document.getElementById("internetHandle");
const tailscaleState = document.getElementById("tailscaleState");
const incomingRequestList = document.getElementById("incomingRequestList");
const incomingRequestEmpty = document.getElementById("incomingRequestEmpty");
const incomingRequestCount = document.getElementById("incomingRequestCount");
const internetTransferList = document.getElementById("internetTransferList");
const internetTransferEmpty = document.getElementById("internetTransferEmpty");
const localView = document.querySelector(".app-shell");
const internetView = document.getElementById("internetView");
const modeToggle = document.getElementById("modeToggle");
const themeToggle = document.getElementById("themeToggle");

let devices = [];
let discoveredIP = null;
let discoveredPort = null;
let historyItems = 0;
let currentFolderPreview = null;
let activeTransferId = null;
const transferHistory = new Map();
const transferLogs = new Map();
let activeTransferDirection = "sent";
let tailscalePeers = [];
let selectedInternetPeer = null;
let tailscaleRequestId = 0;
const incomingRequestCards = new Map();
const internetTransferCards = new Map();

function internetPeerKey(peer) {
    return `${peer.network || "tailscale"}:${peer.ip}:${peer.port}`;
}

function setAppMode(mode) {
    const isInternet = mode === "internet";
    document.body.classList.toggle("internet-mode", isInternet);
    localView.setAttribute("aria-hidden", String(isInternet));
    localView.inert = isInternet;
    internetView.setAttribute("aria-hidden", String(!isInternet));
    internetView.inert = !isInternet;
    modeToggle.setAttribute(
        "aria-label",
        isInternet ? "Switch to local network sharing" : "Switch to Internet sharing"
    );
    modeToggle.title = isInternet ? "Local network sharing" : "Internet sharing";
    if (isInternet) searchTailnet();
}

function setTheme(theme) {
    const isLight = theme === "light";
    document.body.dataset.theme = isLight ? "light" : "dark";
    themeToggle.setAttribute(
        "aria-label",
        isLight ? "Switch to dark theme" : "Switch to light theme"
    );
    themeToggle.title = isLight ? "Switch to dark theme" : "Switch to light theme";
    localStorage.setItem("file-sharing-theme", isLight ? "light" : "dark");
}

modeToggle.addEventListener("click", () => {
    setAppMode(document.body.classList.contains("internet-mode") ? "local" : "internet");
});

themeToggle.addEventListener("click", () => {
    setTheme(document.body.dataset.theme === "light" ? "dark" : "light");
});

setAppMode("local");
setTheme(localStorage.getItem("file-sharing-theme") === "light" ? "light" : "dark");

function renderTailnetPeers() {
    internetPeerResults.innerHTML = "";
    if (tailscalePeers.length === 0) return;

    for (const peer of tailscalePeers) {
        const row = document.createElement("div");
        row.className = "internet-peer-row";
        const info = document.createElement("div");
        info.className = "internet-peer-info";
        const name = document.createElement("strong");
        name.textContent = peer.name;
        const address = document.createElement("span");
        address.textContent = peer.network === "local-instance"
            ? `Another app on this PC · Port ${peer.port}`
            : `${peer.ip} · Online on Tailscale`;
        info.append(name, address);
        const select = document.createElement("button");
        select.type = "button";
        select.className = "secondary-button";
        select.textContent = selectedInternetPeer && internetPeerKey(selectedInternetPeer) === internetPeerKey(peer)
            ? "Selected"
            : "Select";
        select.addEventListener("click", () => {
            selectedInternetPeer = peer;
            internetSelectedName.textContent = peer.name;
            internetSelectedAddress.textContent = `${peer.ip}:${peer.port}`;
            internetSelectedPeer.hidden = false;
            renderTailnetPeers();
        });
        row.append(info, select);
        internetPeerResults.appendChild(row);
    }
}

function searchTailnet(query = "") {
    const requestId = ++tailscaleRequestId;
    internetDirectoryTitle.textContent = "Checking your Tailscale connection…";
    internetDirectoryMessage.textContent = "Looking for online devices in your tailnet.";
    ipcRenderer.send("tailscale-search", query, requestId);
}

internetSearch.addEventListener("click", () => {
    internetRecipient.value = "";
    searchTailnet();
});
internetRecipient.addEventListener("keydown", event => {
    if (event.key === "Enter") searchTailnet(internetRecipient.value);
});

ipcRenderer.on("tailscale-peers", (event, result) => {
    if (result.requestId !== tailscaleRequestId) return;
    tailscalePeers = result.peers || [];
    if (result.self) {
        internetHandle.textContent = result.self.name;
        tailscaleState.replaceChildren(document.createElement("i"), document.createTextNode(` Connected · ${result.self.ip || "tailnet"}`));
        tailscaleState.classList.remove("disconnected");
    } else if (result.error) {
        internetHandle.textContent = "Not connected";
        tailscaleState.replaceChildren(document.createElement("i"), document.createTextNode(" Tailscale unavailable"));
        tailscaleState.classList.add("disconnected");
    }

    if (selectedInternetPeer) {
        const refreshedPeer = tailscalePeers.find(peer => internetPeerKey(peer) === internetPeerKey(selectedInternetPeer));
        if (refreshedPeer) {
            selectedInternetPeer = refreshedPeer;
            internetSelectedName.textContent = refreshedPeer.name;
            internetSelectedAddress.textContent = `${refreshedPeer.ip}:${refreshedPeer.port}`;
        } else {
            selectedInternetPeer = null;
            internetSelectedPeer.hidden = true;
        }
    }
    if (tailscalePeers.length === 0) {
        internetDirectoryState.hidden = false;
        internetDirectoryTitle.textContent = result.error ? "Tailscale is not ready" : "No matching online devices";
        internetDirectoryMessage.textContent = result.error || "Sign in to the same tailnet on another PC and make sure it is online.";
    } else {
        internetDirectoryState.hidden = true;
        internetDirectoryTitle.textContent = `${tailscalePeers.length} online device${tailscalePeers.length === 1 ? "" : "s"} found`;
        internetDirectoryMessage.textContent = "Select a device, choose files or a folder, then wait for the receiver to accept.";
    }
    renderTailnetPeers();
});

internetSendFiles.addEventListener("click", () => {
    if (!selectedInternetPeer) return;
    ipcRenderer.send("send-file", selectedInternetPeer.ip, selectedInternetPeer.port, selectedInternetPeer.name);
});
internetSendFolder.addEventListener("click", () => {
    if (!selectedInternetPeer) return;
    ipcRenderer.send("send-folder", selectedInternetPeer.ip, selectedInternetPeer.port, selectedInternetPeer.name);
});

function updateIncomingRequestCount() {
    incomingRequestCount.textContent = String(incomingRequestCards.size);
    incomingRequestEmpty.hidden = incomingRequestCards.size > 0;
}

ipcRenderer.on("incoming-transfer-request", (event, request) => {
    if (incomingRequestCards.has(request.transferId)) return;
    setAppMode("internet");
    const card = document.createElement("article");
    card.className = "incoming-request-card";
    const heading = document.createElement("strong");
    heading.textContent = `${request.senderName} wants to send`;
    const detail = document.createElement("span");
    detail.textContent = `${request.label} · ${request.fileCount} file${request.fileCount === 1 ? "" : "s"} · ${formatFileSize(request.totalBytes)}`;
    const actions = document.createElement("div");
    actions.className = "request-actions";
    const decline = document.createElement("button");
    decline.type = "button";
    decline.className = "secondary-button";
    decline.textContent = "Decline";
    const accept = document.createElement("button");
    accept.type = "button";
    accept.textContent = "Accept";
    decline.addEventListener("click", () => {
        decline.disabled = true;
        accept.disabled = true;
        ipcRenderer.send("transfer-request-decision", request.transferId, false);
    });
    accept.addEventListener("click", () => {
        decline.disabled = true;
        accept.disabled = true;
        accept.textContent = "Accepting…";
        ipcRenderer.send("transfer-request-decision", request.transferId, true);
    });
    actions.append(decline, accept);
    card.append(heading, detail, actions);
    incomingRequestCards.set(request.transferId, card);
    incomingRequestList.prepend(card);
    updateIncomingRequestCount();
});

function removeIncomingRequest(transferId) {
    const card = incomingRequestCards.get(transferId);
    if (card) card.remove();
    incomingRequestCards.delete(transferId);
    updateIncomingRequestCount();
}

ipcRenderer.on("incoming-request-resolved", (event, transferId) => removeIncomingRequest(transferId));
ipcRenderer.on("incoming-request-expired", (event, transferId) => removeIncomingRequest(transferId));

function addInternetTransfer(transfer) {
    if (transfer.network !== "tailscale" || internetTransferCards.has(transfer.transferId)) return;
    internetTransferEmpty.hidden = true;
    const card = document.createElement("article");
    card.className = "internet-transfer-item";
    const title = document.createElement("strong");
    title.textContent = transfer.label;
    const detail = document.createElement("span");
    detail.textContent = transfer.direction === "sent"
        ? `To ${transfer.peerName || transfer.peerIp} · Waiting for receiver approval`
        : `From ${transfer.peerName || transfer.peerIp} · Receiving`;
    const meter = document.createElement("progress");
    meter.max = 100;
    meter.value = 0;
    card.append(title, detail, meter);
    internetTransferList.prepend(card);
    internetTransferCards.set(transfer.transferId, { detail, meter });
}

function showHotspot() {
    hotspotModal.classList.add("open");
    hotspotModal.setAttribute("aria-hidden", "false");
}

function hideHotspot() {
    hotspotModal.classList.remove("open");
    hotspotModal.setAttribute("aria-hidden", "true");
}

openHotspot.addEventListener("click", showHotspot);
closeHotspot.addEventListener("click", hideHotspot);
hotspotModal.addEventListener("click", event => {
    if (event.target === hotspotModal) hideHotspot();
});
startHotspot.addEventListener("click", () => {
    hotspotStatus.textContent = "Trying to start a Windows Wi-Fi hotspot...";
    ipcRenderer.send("hotspot-start");
});
openWifiSettings.addEventListener("click", () => ipcRenderer.send("hotspot-open-settings", "wifi"));
openMobileHotspotSettings.addEventListener("click", () => ipcRenderer.send("hotspot-open-settings", "hotspot"));

ipcRenderer.on("hotspot-status", (event, result) => {
    hotspotStatus.textContent = result.message;
    hotspotStatus.classList.toggle("error-text", !result.ok);
    if (result.ok && result.ssid && result.password) {
        hotspotCredentials.hidden = false;
        hotspotCredentials.textContent = `Wi-Fi name: ${result.ssid} · Password: ${result.password}`;
    }
    if (result.ip) {
        hotspotAddress.textContent = `${result.ip}:${result.port}`;
        hotspotAddressBox.hidden = false;
    }
});

ipcRenderer.on("my-port", (event, localPort, localIp, localName) => {
    portElement.textContent = `${localName || "This PC"} · ${localIp}:${localPort}`;
});

ipcRenderer.on("device-found", (event, ip, port, name) => {
    const existing = devices.find(device => device.ip === ip && device.port === port);
    if (existing) {
        existing.name = name || existing.name;
    } else {
        devices.push({ ip, port, name: name || ip });
        renderDevices();
    }
});

function selectDevice(ip, port, name) {
    discoveredIP = ip;
    discoveredPort = port;
    status.textContent = `${name || ip} (${ip}:${port})`;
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
        name.textContent = device.name || device.ip;
        const detail = document.createElement("span");
        detail.textContent = `${device.ip}:${device.port}${device.manual ? " · Manually connected" : ""}`;
        copy.append(name, detail);

        li.append(avatar, copy);
        li.onclick = () => selectDevice(device.ip, device.port, device.name);
        deviceList.appendChild(li);
    });
}

sendFolder.addEventListener("click", () => {
    if (!discoveredIP) {
        status.textContent = "Select a device first";
        return;
    }
    ipcRenderer.send("send-folder", discoveredIP, discoveredPort, selectedDeviceName());
});

send.addEventListener("click", () => {
    if (!discoveredIP) {
        status.textContent = "Select a device first";
        return;
    }
    ipcRenderer.send("send-file", discoveredIP, discoveredPort, selectedDeviceName());
});

function selectedDeviceName() {
    const selected = devices.find(device => device.ip === discoveredIP && device.port === discoveredPort);
    return selected ? selected.name : discoveredIP;
}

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

    const header = document.createElement("button");
    header.type = "button";
    header.className = "history-item-header folder-history-toggle";
    header.setAttribute("aria-expanded", "false");

    const icon = document.createElement("div");
    icon.className = "history-item-icon";
    icon.textContent = isFolder ? "▰" : "✓";

    const copy = document.createElement("div");
    copy.className = "history-item-copy";
    const name = document.createElement("strong");
    name.textContent = transfer.label;
    const summary = document.createElement("span");
    const fileCount = transfer.fileCount || (transfer.files ? transfer.files.length : 1);
    summary.textContent = isFolder || fileCount > 1
        ? `${fileCount} files · ${formatFileSize(transfer.totalBytes)}`
        : formatFileSize(transfer.totalBytes);
    const origin = document.createElement("span");
    origin.className = "history-origin";
    origin.textContent = `${transfer.direction === "received" ? "From" : "To"} ${transfer.peerName || transfer.peerIp || "Unknown device"}${transfer.peerIp ? ` · ${transfer.peerIp}` : ""}`;
    copy.append(name, summary, origin);
    header.append(icon, copy);
    item.appendChild(header);

    const files = document.createElement("div");
    files.className = "history-files";
    header.addEventListener("click", () => {
        const expanded = item.classList.toggle("expanded");
        header.setAttribute("aria-expanded", String(expanded));
    });
    item.appendChild(files);
    historyList.prepend(item);

    const record = { item, header, summary, origin, files, transfer, listedFiles: new Set(), fileRows: new Map() };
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

    const fileCount = record.transfer.fileCount || (record.transfer.files ? record.transfer.files.length : 1);
    if (fileCount === 1 && !record.transfer.folderName) {
        record.summary.textContent = formatFileSize(file.size);
    }

    const row = document.createElement("button");
    row.type = "button";
    row.className = "history-file";
    row.title = `View transfer details for ${file.relativePath}`;
    const fileName = document.createElement("span");
    fileName.textContent = file.relativePath;
    const fileSize = document.createElement("span");
    fileSize.textContent = `${formatFileSize(file.size)} · ${file.status || "pending"}`;
    row.append(fileName, fileSize);
    row.addEventListener("click", event => {
        event.stopPropagation();
        openLogs(transferId);
    });
    record.fileRows.set(file.relativePath, fileSize);
    record.files.appendChild(row);
    if (record.transfer.folderName || fileCount > 1) {
        record.summary.textContent = `${record.listedFiles.size} files · ${formatFileSize(record.transfer.totalBytes)}`;
    }
}

ipcRenderer.on("transfer-start", (event, transfer) => {
    const empty = historyList.querySelector(".empty-history");
    if (empty) empty.remove();
    addTransferHistory(transfer);
    addInternetTransfer(transfer);
    const logFiles = new Map();
    (transfer.files || []).forEach(file => {
        logFiles.set(file.relativePath, { ...file, status: file.status || "pending" });
    });
    transferLogs.set(transfer.transferId, { ...transfer, files: logFiles });
    activeTransferId = transfer.transferId;
    activeTransferDirection = transfer.direction || "sent";
    progress.value = 0;
    status.textContent = `${activeTransferDirection === "received" ? "Receiving" : "Preparing"} ${transfer.label}…`;
});

ipcRenderer.on("transfer-file", (event, file) => {
    addTransferFile(file.transferId, file);
    const log = transferLogs.get(file.transferId);
    if (log) {
        const existing = log.files.get(file.relativePath) || {};
        log.files.set(file.relativePath, { ...existing, ...file, status: existing.status || "pending" });
    }
    if (transferLogsModal.classList.contains("open")) renderTransferLogs();
});

ipcRenderer.on("transfer-progress", (event, update) => {
    const internetTransfer = internetTransferCards.get(update.transferId);
    if (internetTransfer) {
        internetTransfer.meter.value = update.totalBytes
            ? Math.min(100, (update.transferredBytes / update.totalBytes) * 100)
            : 0;
        internetTransfer.detail.textContent = `${Math.floor(internetTransfer.meter.value)}% · ${formatFileSize(update.transferredBytes)} of ${formatFileSize(update.totalBytes)}`;
    }
    if (activeTransferId !== update.transferId) return;
    progress.value = update.totalBytes
        ? Math.min(100, (update.transferredBytes / update.totalBytes) * 100)
        : 0;
    status.textContent = `${activeTransferDirection === "received" ? "Receiving" : "Sending"}: ${Math.floor(progress.value)}%`;
});

ipcRenderer.on("transfer-file-result", (event, result) => {
    const internetTransfer = internetTransferCards.get(result.transferId);
    if (internetTransfer && result.status === "failed") {
        internetTransfer.detail.textContent = `Failed: ${result.error || "file transfer failed"}`;
    }
    const log = transferLogs.get(result.transferId);
    if (log) {
        const existing = log.files.get(result.relativePath) || { relativePath: result.relativePath };
        log.files.set(result.relativePath, { ...existing, ...result });
    }
    const record = transferHistory.get(result.transferId);
    if (record) {
        if (!record.listedFiles.has(result.relativePath)) {
            addTransferFile(result.transferId, { relativePath: result.relativePath, size: 0 });
        }
        const fileStatus = record.fileRows.get(result.relativePath);
        const loggedFile = log && log.files.get(result.relativePath);
        if (fileStatus) fileStatus.textContent = `${formatFileSize((loggedFile && loggedFile.size) || 0)} · ${result.status}`;
    }
    if (transferLogsModal.classList.contains("open")) renderTransferLogs();
});

ipcRenderer.on("transfer-complete", (event, completion) => {
    const result = typeof completion === "string"
        ? { transferId: completion, failedCount: 0, fileCount: 1 }
        : completion;
    const internetTransfer = internetTransferCards.get(result.transferId);
    if (internetTransfer) {
        internetTransfer.meter.value = 100;
        internetTransfer.detail.textContent = result.failedCount
            ? `Finished with ${result.failedCount} failed file${result.failedCount === 1 ? "" : "s"}`
            : "Transfer complete";
    }
    if (activeTransferId !== result.transferId) return;
    progress.value = 100;
    status.textContent = result.failedCount
        ? `Finished with ${result.failedCount} failed file${result.failedCount === 1 ? "" : "s"}`
        : "Transfer complete";
    setTimeout(() => {
        if (activeTransferId === result.transferId) progress.value = 0;
    }, 1400);
});

ipcRenderer.on("transfer-error", (event, message) => {
    status.textContent = message;
    transferLogs.set(`error-${Date.now()}`, {
        label: "Transfer error",
        direction: "sent",
        peerName: "",
        peerIp: "",
        files: new Map([["Error", { relativePath: message, status: "failed", error: message }]])
    });
    if (transferLogsModal.classList.contains("open")) renderTransferLogs();
});

function renderTransferLogs(transferId = null) {
    transferLogsList.innerHTML = "";
    const entries = Array.from(transferLogs.entries()).reverse()
        .filter(([id]) => !transferId || id === transferId);
    if (entries.length === 0) {
        transferLogsList.textContent = "No transfer logs yet.";
        return;
    }
    for (const [, transfer] of entries) {
        const section = document.createElement("section");
        section.className = "transfer-log-entry";
        const title = document.createElement("strong");
        title.textContent = `${transfer.label} · ${transfer.direction === "received" ? "From" : "To"} ${transfer.peerName || transfer.peerIp || "unknown device"}${transfer.peerIp ? ` (${transfer.peerIp})` : ""}`;
        section.appendChild(title);
        for (const file of transfer.files.values()) {
            const row = document.createElement("div");
            row.className = `transfer-log-file ${file.status || "pending"}`;
            const fileName = document.createElement("span");
            fileName.textContent = file.relativePath;
            const detail = document.createElement("span");
            detail.textContent = file.error ? `Failed · ${file.error}` : file.status || "Pending";
            row.append(fileName, detail);
            section.appendChild(row);
        }
        transferLogsList.appendChild(section);
    }
}

function openLogs(transferId = null) {
    renderTransferLogs(transferId);
    transferLogsModal.classList.add("open");
    transferLogsModal.setAttribute("aria-hidden", "false");
}

viewLogs.addEventListener("click", () => openLogs());
closeLogsModal.addEventListener("click", () => {
    transferLogsModal.classList.remove("open");
    transferLogsModal.setAttribute("aria-hidden", "true");
});
transferLogsModal.addEventListener("click", event => {
    if (event.target === transferLogsModal) closeLogsModal.click();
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
    event.dataTransfer.dropEffect = "copy";
    dropArea.classList.add("dragging");
});
dropArea.addEventListener("dragenter", event => {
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
        .map(file => {
            try {
                return webUtils && webUtils.getPathForFile
                    ? webUtils.getPathForFile(file)
                    : file.path;
            } catch (error) {
                console.error("Could not read dropped file path", error);
                return "";
            }
        })
        .filter(Boolean);
    if (filePaths.length > 0) ipcRenderer.send("dropped-files", filePaths, discoveredIP, discoveredPort);
    else status.textContent = "Could not read the dropped file path";
});

for (const type of ["dragenter", "dragover", "drop"]) {
    document.addEventListener(type, event => event.preventDefault());
}

dropArea.addEventListener("click", () => {
    if (!discoveredIP) status.textContent = "Select a device first";
    else ipcRenderer.send("send-file", discoveredIP, discoveredPort, selectedDeviceName());
});

reload.addEventListener("click", () => {
    devices = [];
    discoveredIP = null;
    discoveredPort = null;
    status.textContent = "Scanning the network…";
    renderDevices();
    ipcRenderer.send("reload-please");
});

ipcRenderer.on("local-scan-complete", () => {
    if (devices.length === 0) {
        renderDevices();
        status.textContent = "No devices found. In VMware, use Bridged networking; otherwise connect by IP and port.";
    }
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

ipcRenderer.on("manual-device", (event, ip, port, name) => {
    const device = { ip, port, name: name || ip, manual: true };
    if (!devices.some(item => item.ip === ip && item.port === port)) devices.push(device);
    selectDevice(ip, port, device.name);
});

ipcRenderer.on("manual-device-error", (event, message) => {
    status.textContent = message;
});

renderDevices();
