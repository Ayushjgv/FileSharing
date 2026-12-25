const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const tls = require('tls');

const CHUNK_SIZE = 8 * 1024 * 1024;
const CHUNK_CONCURRENCY = 4;
const MAX_CHUNK_RETRIES = 2;
const MAX_METADATA_SIZE = 64 * 1024;

function writeControlResponse(socket, result) {
    const payload = Buffer.from(JSON.stringify(result));
    const header = Buffer.alloc(4);
    header.writeUInt32BE(payload.length);
    socket.end(Buffer.concat([header, payload]));
}

function safeDestination(metadata, destinationRoot) {
    const name = path.basename(metadata.name || 'received-file');
    if (metadata.folderName) {
        const folderName = path.basename(metadata.folderName).replace(/[^a-zA-Z0-9_. -]/g, '_');
        const relativeParts = String(metadata.relativePath || name)
            .replace(/\\/g, '/')
            .split('/')
            .filter(part => part && part !== '..' && part !== '.' && !part.includes(':'));
        if (relativeParts.length === 0) throw new Error('Invalid relative file path');
        return path.join(destinationRoot, `received_${folderName}`, ...relativeParts);
    }
    return path.join(destinationRoot, `received_${name}`);
}

function isUuid(value) {
    return typeof value === 'string'
        && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value);
}

async function hashFile(filePath) {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
    return hash.digest('hex');
}

function validChunkMetadata(metadata) {
    if (metadata.control !== 'file-chunk'
        || !isUuid(metadata.transferId)
        || !isUuid(metadata.fileId)
        || !Number.isSafeInteger(metadata.size)
        || metadata.size < 0
        || !Number.isSafeInteger(metadata.totalBytes)
        || metadata.totalBytes < 0
        || typeof metadata.fileChecksum !== 'string'
        || !/^[\da-f]{64}$/i.test(metadata.fileChecksum)
        || !Number.isInteger(metadata.fileCount)
        || metadata.fileCount < 1
        || !Number.isInteger(metadata.chunkIndex)
        || !Number.isInteger(metadata.chunkCount)
        || metadata.chunkCount < 1
        || metadata.chunkSize !== CHUNK_SIZE
        || metadata.chunkIndex < 0
        || metadata.chunkIndex >= metadata.chunkCount) return false;

    const expectedChunkCount = Math.max(1, Math.ceil(metadata.size / CHUNK_SIZE));
    if (metadata.chunkCount !== expectedChunkCount) return false;

    const expectedOffset = metadata.chunkIndex * CHUNK_SIZE;
    const expectedLength = Math.min(CHUNK_SIZE, Math.max(0, metadata.size - expectedOffset));
    return metadata.offset === expectedOffset && metadata.payloadSize === expectedLength;
}

async function writeAt(fileHandle, buffer, position) {
    let written = 0;
    while (written < buffer.length) {
        const result = await fileHandle.write(buffer, written, buffer.length - written, position + written);
        if (result.bytesWritten === 0) throw new Error('Could not write received chunk to disk');
        written += result.bytesWritten;
    }
}

function createTcpTransferHandler({ deviceName, getPort, destinationRoot = process.cwd(), onEvent }) {
    const transfers = new Map();

    function emit(channel, data) {
        if (onEvent) onEvent(channel, data);
    }

    function createTransfer(metadata, senderIp) {
        const transfer = {
            transferId: metadata.transferId,
            totalBytes: metadata.totalBytes,
            fileCount: metadata.fileCount,
            receivedBytes: 0,
            completedFiles: 0,
            failedFiles: 0,
            completionNotified: false,
            files: new Map()
        };
        transfers.set(transfer.transferId, transfer);
        emit('transfer-start', {
            transferId: transfer.transferId,
            label: metadata.label || metadata.folderName || metadata.name,
            folderName: metadata.folderName || null,
            totalBytes: transfer.totalBytes,
            fileCount: transfer.fileCount,
            files: null,
            direction: 'received',
            peerName: metadata.senderName || senderIp,
            peerIp: senderIp,
            network: 'local'
        });
        return transfer;
    }

    function getOrCreateFile(transfer, metadata) {
        let file = transfer.files.get(metadata.fileId);
        if (file) {
            if (file.size !== metadata.size
                || file.chunkCount !== metadata.chunkCount
                || file.fileChecksum !== metadata.fileChecksum
                || file.relativePath !== (metadata.relativePath || metadata.name)) {
                throw new Error('File chunk metadata does not match earlier chunks');
            }
            return file;
        }

        const destination = safeDestination(metadata, destinationRoot);
        const tempPath = `${destination}.${metadata.transferId}.${metadata.fileId}.part`;
        file = {
            id: metadata.fileId,
            size: metadata.size,
            chunkCount: metadata.chunkCount,
            fileChecksum: metadata.fileChecksum,
            relativePath: metadata.relativePath || metadata.name,
            destination,
            tempPath,
            receivedChunks: new Map(),
            fileHandlePromise: null,
            handleClosed: false,
            finalized: false,
            failed: false,
            completionPromise: null
        };
        file.fileHandlePromise = fs.promises.mkdir(path.dirname(destination), { recursive: true })
            .then(() => fs.promises.open(tempPath, 'w+'));
        transfer.files.set(file.id, file);
        emit('transfer-file', {
            transferId: transfer.transferId,
            relativePath: file.relativePath,
            size: file.size
        });
        return file;
    }

    function completeTransferIfReady(transfer) {
        if (transfer.completionNotified || transfer.completedFiles !== transfer.fileCount) return;
        transfer.completionNotified = true;
        emit('transfer-complete', {
            transferId: transfer.transferId,
            failedCount: transfer.failedFiles,
            fileCount: transfer.fileCount
        });
        transfers.delete(transfer.transferId);
    }

    async function finalizeFile(transfer, file, finalChunkIndex, finalChunkSize) {
        if (file.finalized) return;
        if (file.completionPromise) return file.completionPromise;

        file.completionPromise = (async () => {
            const handle = await file.fileHandlePromise;
            await handle.truncate(file.size);
            await handle.close();
            file.handleClosed = true;
            const actualChecksum = await hashFile(file.tempPath);
            if (actualChecksum !== file.fileChecksum) {
                file.receivedChunks.delete(finalChunkIndex);
                transfer.receivedBytes -= finalChunkSize;
                file.fileHandlePromise = fs.promises.open(file.tempPath, 'r+');
                file.handleClosed = false;
                emit('transfer-progress', {
                    transferId: transfer.transferId,
                    transferredBytes: transfer.receivedBytes,
                    totalBytes: transfer.totalBytes
                });
                throw new Error(`File ${file.relativePath} failed its SHA-256 integrity check`);
            }
            await fs.promises.rm(file.destination, { force: true });
            await fs.promises.rename(file.tempPath, file.destination);
            file.finalized = true;
            transfer.completedFiles += 1;
            emit('transfer-file-result', {
                transferId: transfer.transferId,
                relativePath: file.relativePath,
                status: 'success'
            });
            completeTransferIfReady(transfer);
        })();
        try {
            return await file.completionPromise;
        } catch (error) {
            file.completionPromise = null;
            throw error;
        }
    }

    async function failFile(transfer, file, error) {
        if (file.finalized || file.failed) return;
        file.failed = true;
        transfer.failedFiles += 1;
        transfer.completedFiles += 1;
        if (file.fileHandlePromise && !file.handleClosed) {
            try {
                const handle = await file.fileHandlePromise;
                await handle.close();
                file.handleClosed = true;
            } catch (cleanupError) {
                if (cleanupError.code !== 'ENOENT') {
                    error = new Error(`${error.message}; could not close partial file: ${cleanupError.message}`);
                }
            }
        }
        try {
            await fs.promises.rm(file.tempPath, { force: true });
        } catch (cleanupError) {
            error = new Error(`${error.message}; could not remove partial file: ${cleanupError.message}`);
        }
        emit('transfer-file-result', {
            transferId: transfer.transferId,
            relativePath: file.relativePath,
            status: 'failed',
            error: error.message
        });
        completeTransferIfReady(transfer);
    }

    async function processChunk(transfer, file, metadata, payload, checksum) {
        const actualChecksum = crypto.createHash('sha256').update(payload).digest();
        if (!crypto.timingSafeEqual(actualChecksum, checksum)) {
            throw new Error(`Chunk ${metadata.chunkIndex + 1} checksum mismatch`);
        }
        const existingChecksum = file.receivedChunks.get(metadata.chunkIndex);
        if (existingChecksum) {
            if (!crypto.timingSafeEqual(existingChecksum, checksum)) {
                throw new Error('A retried chunk does not match the already received data');
            }
            return;
        }
        if (file.failed || file.finalized) throw new Error('The file transfer is already complete');

        const handle = await file.fileHandlePromise;
        await writeAt(handle, payload, metadata.offset);
        file.receivedChunks.set(metadata.chunkIndex, checksum);
        transfer.receivedBytes += payload.length;
        emit('transfer-progress', {
            transferId: transfer.transferId,
            transferredBytes: transfer.receivedBytes,
            totalBytes: transfer.totalBytes
        });

        if (file.receivedChunks.size === file.chunkCount) {
            await finalizeFile(transfer, file, metadata.chunkIndex, payload.length);
        }
    }

    async function handleFailure(metadata, senderIp) {
        if (!isUuid(metadata.transferId)
            || !isUuid(metadata.fileId)
            || typeof metadata.relativePath !== 'string') {
            throw new Error('Invalid failed-file metadata');
        }
        let transfer = transfers.get(metadata.transferId);
        if (!transfer) transfer = createTransfer(metadata, senderIp);
        let file = transfer.files.get(metadata.fileId);
        if (!file) file = getOrCreateFile(transfer, { ...metadata, size: metadata.size || 0, chunkCount: 1 });
        await failFile(transfer, file, new Error(metadata.error || 'Sender could not complete this file'));
    }

    return socket => {
        const incomingChunks = [];
        let incomingBytes = 0;
        let firstChunkOffset = 0;
        let metadataLength = null;
        let metadata = null;
        let transfer = null;
        let file = null;
        let processing = false;
        let rerun = false;
        let settled = false;
        const senderIp = socket.remoteAddress && socket.remoteAddress.startsWith('::ffff:')
            ? socket.remoteAddress.slice(7)
            : socket.remoteAddress;

        function takeIncoming(length) {
            if (incomingBytes < length) return null;
            const firstChunk = incomingChunks[0];
            const firstChunkLength = firstChunk.length - firstChunkOffset;
            let result;
            if (firstChunkLength >= length) {
                result = firstChunk.subarray(firstChunkOffset, firstChunkOffset + length);
                firstChunkOffset += length;
                if (firstChunkOffset === firstChunk.length) {
                    incomingChunks.shift();
                    firstChunkOffset = 0;
                }
            } else {
                result = Buffer.allocUnsafe(length);
                let copied = 0;
                while (copied < length) {
                    const chunk = incomingChunks[0];
                    const available = chunk.length - firstChunkOffset;
                    const count = Math.min(available, length - copied);
                    chunk.copy(result, copied, firstChunkOffset, firstChunkOffset + count);
                    copied += count;
                    firstChunkOffset += count;
                    if (firstChunkOffset === chunk.length) {
                        incomingChunks.shift();
                        firstChunkOffset = 0;
                    }
                }
            }
            incomingBytes -= length;
            return result;
        }

        async function consume() {
            if (settled) return;
            if (processing) {
                rerun = true;
                return;
            }
            processing = true;
            try {
                if (!metadata) {
                    if (metadataLength === null) {
                        const header = takeIncoming(4);
                        if (!header) return;
                        metadataLength = header.readUInt32BE(0);
                        if (metadataLength > MAX_METADATA_SIZE) throw new Error('Transfer metadata is too large');
                    }
                    const metadataBuffer = takeIncoming(metadataLength);
                    if (!metadataBuffer) return;
                    metadata = JSON.parse(metadataBuffer.toString());
                    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
                        throw new Error('Invalid transfer metadata');
                    }

                    if (metadata.control === 'discover') {
                        settled = true;
                        writeControlResponse(socket, {
                            ok: true,
                            control: 'discover-response',
                            name: deviceName,
                            port: getPort()
                        });
                        return;
                    }
                    if (metadata.control === 'file-failed') {
                        await handleFailure(metadata, senderIp);
                        settled = true;
                        writeControlResponse(socket, { ok: true });
                        return;
                    }
                    if (!validChunkMetadata(metadata)) throw new Error('Invalid file chunk metadata');
                    transfer = transfers.get(metadata.transferId)
                        || createTransfer(metadata, senderIp);
                    if (transfer.totalBytes !== metadata.totalBytes || transfer.fileCount !== metadata.fileCount) {
                        throw new Error('Transfer metadata does not match earlier chunks');
                    }
                    file = getOrCreateFile(transfer, metadata);
                }
                const packetLength = metadata.payloadSize + 32;
                const packet = takeIncoming(packetLength);
                if (!packet) return;
                const payload = packet.subarray(0, metadata.payloadSize);
                const checksum = packet.subarray(metadata.payloadSize);
                await processChunk(transfer, file, metadata, payload, checksum);
                settled = true;
                writeControlResponse(socket, { ok: true });
            } catch (error) {
                settled = true;
                writeControlResponse(socket, { ok: false, error: error.message });
            } finally {
                processing = false;
                if (rerun && !settled) {
                    rerun = false;
                    void consume();
                }
            }
        }

        socket.on('data', chunk => {
            if (settled) return;
            incomingChunks.push(chunk);
            incomingBytes += chunk.length;
            void consume();
        });
        socket.on('error', error => {
            if (!settled) emit('transfer-error', `TCP transfer connection failed: ${error.message}`);
        });
    };
}

function receiveControlResponse(socket, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
        let response = Buffer.alloc(0);
        let settled = false;
        const finish = (error, result) => {
            if (settled) return;
            settled = true;
            socket.destroy();
            if (error) reject(error);
            else if (!result.ok) reject(new Error(result.error || 'Receiver rejected a transfer chunk'));
            else resolve();
        };

        socket.setTimeout(timeoutMs);
        socket.on('data', chunk => {
            response = Buffer.concat([response, chunk]);
            if (response.length < 4) return;
            const length = response.readUInt32BE(0);
            if (length > MAX_METADATA_SIZE) {
                finish(new Error('Receiver returned an invalid response'));
                return;
            }
            if (response.length < length + 4) return;
            try {
                finish(null, JSON.parse(response.subarray(4, length + 4).toString()));
            } catch (error) {
                finish(new Error(`Invalid receiver response: ${error.message}`));
            }
        });
        socket.once('timeout', () => finish(new Error('Timed out waiting for the receiver')));
        socket.once('error', error => finish(error));
        socket.once('close', () => {
            if (!settled) finish(new Error('Connection closed before the receiver confirmed the chunk'));
        });
    });
}

function sendChunk(ip, port, metadata, payload, checksum) {
    return new Promise((resolve, reject) => {
        const socket = tls.connect({
            host: ip,
            port,
            minVersion: 'TLSv1.2',
            rejectUnauthorized: false
        });
        socket.setNoDelay(true);
        const response = receiveControlResponse(socket);
        socket.once('secureConnect', () => {
            const metadataBuffer = Buffer.from(JSON.stringify(metadata));
            const data = Buffer.allocUnsafe(4 + metadataBuffer.length);
            data.writeUInt32BE(metadataBuffer.length, 0);
            metadataBuffer.copy(data, 4);
            socket.write(data);
            socket.write(payload);
            socket.end(checksum);
        });
        response.then(resolve, reject);
    });
}

function sendFailure(ip, port, metadata, error) {
    return new Promise((resolve, reject) => {
        const socket = tls.connect({
            host: ip,
            port,
            minVersion: 'TLSv1.2',
            rejectUnauthorized: false
        });
        const response = receiveControlResponse(socket, 8000);
        socket.once('secureConnect', () => {
            const payload = Buffer.from(JSON.stringify({
                ...metadata,
                control: 'file-failed',
                error: error.message
            }));
            const header = Buffer.alloc(4);
            header.writeUInt32BE(payload.length);
            socket.end(Buffer.concat([header, payload]));
        });
        response.then(resolve, reject);
    });
}

async function sendFileChunks(ip, port, file, transferInfo, onProgress) {
    const fileId = crypto.randomUUID();
    const chunkCount = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));
    const baseMetadata = {
        transferId: transferInfo.transferId,
        fileId,
        name: path.basename(file.absolutePath),
        relativePath: file.relativePath,
        size: file.size,
        fileChecksum: null,
        totalBytes: transferInfo.totalBytes,
        fileCount: transferInfo.fileCount,
        folderName: transferInfo.folderName,
        label: transferInfo.label,
        senderName: transferInfo.senderName,
        chunkSize: CHUNK_SIZE,
        chunkCount
    };

    let fileHandle;
    try {
        baseMetadata.fileChecksum = await hashFile(file.absolutePath);
        fileHandle = await fs.promises.open(file.absolutePath, 'r');
        let nextChunk = 0;
        let transferError = null;
        const workers = Array.from({ length: Math.min(CHUNK_CONCURRENCY, chunkCount) }, async () => {
            while (!transferError) {
                const chunkIndex = nextChunk;
                nextChunk += 1;
                if (chunkIndex >= chunkCount) return;
                const offset = chunkIndex * CHUNK_SIZE;
                const payloadSize = Math.min(CHUNK_SIZE, Math.max(0, file.size - offset));
                const payload = Buffer.allocUnsafe(payloadSize);
                let bytesRead;
                try {
                    ({ bytesRead } = await fileHandle.read(payload, 0, payloadSize, offset));
                } catch (error) {
                    transferError = new Error(`Could not read ${file.relativePath}: ${error.message}`);
                    return;
                }
                if (bytesRead !== payloadSize) {
                    transferError = new Error(`File changed while reading ${file.relativePath}`);
                    return;
                }
                const checksum = crypto.createHash('sha256').update(payload).digest();
                const metadata = {
                    ...baseMetadata,
                    control: 'file-chunk',
                    chunkIndex,
                    offset,
                    payloadSize
                };
                let lastError;
                for (let attempt = 0; attempt <= MAX_CHUNK_RETRIES; attempt += 1) {
                    try {
                        await sendChunk(ip, port, metadata, payload, checksum);
                        lastError = null;
                        break;
                    } catch (error) {
                        lastError = error;
                    }
                }
                if (lastError) {
                    transferError = new Error(`Chunk ${chunkIndex + 1}/${chunkCount} failed: ${lastError.message}`);
                    return;
                }
                if (onProgress) onProgress(payloadSize);
            }
        });
        await Promise.all(workers);
        if (transferError) throw transferError;
    } catch (error) {
        try {
            await sendFailure(ip, port, baseMetadata, error);
        } catch (notificationError) {
            error.message = `${error.message}; receiver cleanup notification failed: ${notificationError.message}`;
        }
        throw error;
    } finally {
        if (fileHandle) await fileHandle.close();
    }
}

module.exports = {
    CHUNK_SIZE,
    createTcpTransferHandler,
    hashFile,
    sendFileChunks,
    validChunkMetadata
};
