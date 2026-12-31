/**
 * What a `Map` needs from the environment before jsdom will let one be constructed: a `Worker`, and
 * the 2D canvas calls MapLibre makes while setting up.
 *
 * The worker here answers nothing. These tests build styles and read back the layers and sources a
 * document produced; none of them waits on tile work, which is the only thing a real worker does.
 */
class SilentWorker implements Partial<Worker> {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    addEventListener(): void {}
    removeEventListener(): void {}
    postMessage(): void {}
    terminate(): void {}
    dispatchEvent(): boolean { return true; }
}

/** jsdom has no `ImageData`, which MapLibre names when deciding how to transfer a message. */
class StubImageData {
    data: Uint8ClampedArray;
    constructor(public width = 0, public height = 0) {
        this.data = new Uint8ClampedArray(width * height * 4);
    }
}

globalThis.ImageData ??= StubImageData as unknown as typeof ImageData;
globalThis.Worker = SilentWorker as unknown as typeof Worker;
globalThis.URL.createObjectURL ??= () => 'blob:worker';
globalThis.URL.revokeObjectURL ??= () => {};
