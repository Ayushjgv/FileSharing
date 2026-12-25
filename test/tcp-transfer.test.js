const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const {
    CHUNK_SIZE,
    createTcpTransferHandler,
    sendFileChunks,
    validChunkMetadata
} = require('../services/tcp-transfer');

async function createReceiver(t, events, destinationRoot) {
    const server = net.createServer({ allowHalfOpen: true }, createTcpTransferHandler({
        deviceName: 'receiver-test',
        getPort: () => server.address().port,
        destinationRoot,
        onEvent: (channel, data) => events.push({ channel, data })
    }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
    }));
    return server.address().port;
}

test('validates chunk offsets, sizes, and chunk counts', () => {
    const metadata = {
        control: 'file-chunk',
        transferId: crypto.randomUUID(),
        fileId: crypto.randomUUID(),
        size: CHUNK_SIZE + 3,
        totalBytes: CHUNK_SIZE + 3,
        fileCount: 1,
        chunkSize: CHUNK_SIZE,
        chunkCount: 2,
        chunkIndex: 1,
        offset: CHUNK_SIZE,
        payloadSize: 3
    };

    assert.equal(validChunkMetadata(metadata), true);
    assert.equal(validChunkMetadata({ ...metadata, offset: 0 }), false);
    assert.equal(validChunkMetadata({ ...metadata, payloadSize: CHUNK_SIZE }), false);
});

test('transfers and verifies a file larger than one TCP chunk', async t => {
    const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fileshare-source-'));
    const destinationRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fileshare-destination-'));
    t.after(() => {
        fs.rmSync(sourceRoot, { recursive: true, force: true });
        fs.rmSync(destinationRoot, { recursive: true, force: true });
    });

    const sourcePath = path.join(sourceRoot, 'large.bin');
    const source = crypto.randomBytes(CHUNK_SIZE + 137);
    fs.writeFileSync(sourcePath, source);
    const events = [];
    const port = await createReceiver(t, events, destinationRoot);
    let sentBytes = 0;

    await sendFileChunks('127.0.0.1', port, {
        absolutePath: sourcePath,
        relativePath: 'nested/large.bin',
        size: source.length
    }, {
        transferId: crypto.randomUUID(),
        totalBytes: source.length,
        fileCount: 1,
        folderName: 'large-set',
        label: 'large.bin',
        senderName: 'sender-test'
    }, bytes => {
        sentBytes += bytes;
    });

    const received = fs.readFileSync(path.join(destinationRoot, 'received_large-set', 'nested', 'large.bin'));
    assert.deepEqual(crypto.createHash('sha256').update(received).digest(),
        crypto.createHash('sha256').update(source).digest());
    assert.equal(sentBytes, source.length);
    assert.equal(events.filter(event => event.channel === 'transfer-file-result' && event.data.status === 'success').length, 1);
    assert.equal(events.some(event => event.channel === 'transfer-complete' && event.data.failedCount === 0), true);
});

test('transfers empty files as an acknowledged zero-byte chunk', async t => {
    const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fileshare-empty-source-'));
    const destinationRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fileshare-empty-destination-'));
    t.after(() => {
        fs.rmSync(sourceRoot, { recursive: true, force: true });
        fs.rmSync(destinationRoot, { recursive: true, force: true });
    });

    const sourcePath = path.join(sourceRoot, 'empty.txt');
    fs.writeFileSync(sourcePath, '');
    const events = [];
    const port = await createReceiver(t, events, destinationRoot);
    await sendFileChunks('127.0.0.1', port, {
        absolutePath: sourcePath,
        relativePath: 'empty.txt',
        size: 0
    }, {
        transferId: crypto.randomUUID(),
        totalBytes: 0,
        fileCount: 1,
        folderName: null,
        label: 'empty.txt',
        senderName: 'sender-test'
    });

    assert.equal(fs.statSync(path.join(destinationRoot, 'received_empty.txt')).size, 0);
    assert.equal(events.some(event => event.channel === 'transfer-file-result' && event.data.status === 'success'), true);
});

test('completes concurrent files under one transfer ID', async t => {
    const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fileshare-multi-source-'));
    const destinationRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fileshare-multi-destination-'));
    t.after(() => {
        fs.rmSync(sourceRoot, { recursive: true, force: true });
        fs.rmSync(destinationRoot, { recursive: true, force: true });
    });

    const contents = [
        crypto.randomBytes(32 * 1024),
        crypto.randomBytes(48 * 1024)
    ];
    const files = contents.map((content, index) => {
        const absolutePath = path.join(sourceRoot, `file-${index}.bin`);
        fs.writeFileSync(absolutePath, content);
        return { absolutePath, relativePath: path.basename(absolutePath), size: content.length };
    });
    const events = [];
    const port = await createReceiver(t, events, destinationRoot);
    const transferId = crypto.randomUUID();
    const transferInfo = {
        transferId,
        totalBytes: contents.reduce((total, content) => total + content.length, 0),
        fileCount: files.length,
        folderName: null,
        label: 'two files',
        senderName: 'sender-test'
    };

    await Promise.all(files.map(file => sendFileChunks('127.0.0.1', port, file, transferInfo)));

    files.forEach((file, index) => {
        assert.deepEqual(
            fs.readFileSync(path.join(destinationRoot, `received_${path.basename(file.absolutePath)}`)),
            contents[index]
        );
    });
    const completions = events.filter(event => event.channel === 'transfer-complete');
    assert.equal(completions.length, 1);
    assert.equal(completions[0].data.fileCount, 2);
    assert.equal(completions[0].data.failedCount, 0);
});

test('records an unavailable file and continues the rest of its transfer', async t => {
    const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fileshare-failure-source-'));
    const destinationRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fileshare-failure-destination-'));
    t.after(() => {
        fs.rmSync(sourceRoot, { recursive: true, force: true });
        fs.rmSync(destinationRoot, { recursive: true, force: true });
    });

    const goodContent = crypto.randomBytes(12 * 1024);
    const goodPath = path.join(sourceRoot, 'good.bin');
    fs.writeFileSync(goodPath, goodContent);
    const transferId = crypto.randomUUID();
    const transferInfo = {
        transferId,
        totalBytes: goodContent.length + 1,
        fileCount: 2,
        folderName: null,
        label: 'two files',
        senderName: 'sender-test'
    };
    const events = [];
    const port = await createReceiver(t, events, destinationRoot);

    const results = await Promise.allSettled([
        sendFileChunks('127.0.0.1', port, {
            absolutePath: path.join(sourceRoot, 'missing.bin'),
            relativePath: 'missing.bin',
            size: 1
        }, transferInfo),
        sendFileChunks('127.0.0.1', port, {
            absolutePath: goodPath,
            relativePath: 'good.bin',
            size: goodContent.length
        }, transferInfo)
    ]);

    assert.equal(results.filter(result => result.status === 'rejected').length, 1);
    assert.deepEqual(fs.readFileSync(path.join(destinationRoot, 'received_good.bin')), goodContent);
    const failures = events.filter(event => event.channel === 'transfer-file-result' && event.data.status === 'failed');
    assert.equal(failures.length, 1);
    assert.equal(failures[0].data.relativePath, 'missing.bin');
    const completions = events.filter(event => event.channel === 'transfer-complete');
    assert.equal(completions.length, 1);
    assert.equal(completions[0].data.failedCount, 1);
});
