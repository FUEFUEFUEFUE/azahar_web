'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Worker: ThreadWorker } = require('node:worker_threads');

class TestFile extends Blob {}

const workerSource = `
    const { parentPort } = require('node:worker_threads');
    parentPort.on('message', async ({ mode, blob, control, offsetBox, data }) => {
        const bytes = new Uint8Array(data);
        parentPort.postMessage({ ready: true });
        for (;;) {
            Atomics.wait(control, 0, 0);
            if (Atomics.load(control, 0) === -1) return;
            const start = offsetBox[0];
            const end = Math.min(blob.size, start + control[1]);
            if (mode === 'direct' && start > 0) {
                const error = new TextEncoder().encode('tail read failed');
                bytes.set(error);
                control[1] = error.length;
                control[2] = 1;
            } else {
                const chunk = new Uint8Array(await blob.slice(start, end).arrayBuffer());
                bytes.set(chunk);
                control[1] = chunk.length;
                control[2] = 0;
            }
            Atomics.store(control, 0, 2);
        }
    });
`;

class TestWorker {
    constructor() {
        this.thread = new ThreadWorker(workerSource, { eval: true });
        this.thread.on('message', data => this.onmessage?.({ data }));
        this.thread.on('error', error => this.onerror?.(error));
    }

    postMessage(message) {
        this.thread.postMessage(message);
    }

    terminate() {
        return this.thread.terminate();
    }
}

async function main() {
    const cleanupDirectory = {
        async removeEntry() {},
    };
    const navigator = {
        storage: {
            async estimate() {
                return { quota: (128 << 10) + (300 << 20), usage: 0 };
            },
            async getDirectory() {
                return {
                    async getDirectoryHandle() {
                        return cleanupDirectory;
                    },
                };
            },
        },
    };
    const window = {};
    vm.runInNewContext(
        fs.readFileSync(path.join(__dirname, '../web/azahar_romfs.js'), 'utf8'),
        {
            window,
            Worker: TestWorker,
            navigator,
            Blob,
            File: TestFile,
            URL,
            SharedArrayBuffer,
            Int32Array,
            Float64Array,
            Uint8Array,
            Atomics,
            TextDecoder,
            TextEncoder,
            performance,
            console,
        },
    );

    const contents = Uint8Array.from({ length: 128 << 10 }, (_, index) => index % 251);
    const file = new TestFile([contents]);
    let node;
    const FS = {
        mkdirTree() {},
        unlink() {},
        createFile(_parent, _name, options) {
            node = { contents: options.contents, stream_ops: {} };
            return node;
        },
    };

    try {
        await window.AzaharRomFS.mount(FS, '/rom.3ds', file, {
            preferStaged: true,
            requireStaged: true,
        });
        assert.equal(window.AzaharRomFS.isStaged('/rom.3ds'), true,
            'a Chromebook ROM should be staged before it is mounted');

        const output = new Uint8Array(16);
        node.stream_ops.read({ node }, output, 0, output.length, 65530);
        assert.deepEqual(output, contents.subarray(65530, 65546),
            'the staged reader should serve ROM bytes correctly');

        await window.AzaharRomFS.mount(FS, '/tail.3ds', file);
        assert.equal(window.AzaharRomFS.isStaged('/tail.3ds'), true,
            'a failed tail probe should switch to a staged ROM copy');
        window.AzaharRomFS.unmount(FS, '/tail.3ds');

        navigator.storage.getDirectory = undefined;
        await assert.rejects(
            window.AzaharRomFS.mount(FS, '/rom.3ds', file, {
                preferStaged: true,
                requireStaged: true,
            }),
            /Private browser storage is unavailable/,
            'a required staged mount should fail before direct file reads',
        );
    } finally {
        window.AzaharRomFS.unmount(FS, '/rom.3ds');
    }
    console.log('Lazy ROM tail-probe regression passed.');
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
