/** Read gzip output as raw bytes with a byte limit before buffering it. */
export async function decompressGzipBytes(bytes: Uint8Array, limit: number): Promise<Uint8Array> {
    const reader = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > limit) {
                await reader.cancel();
                throw new Error('decompressed payload too large');
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    const out = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return out;
}

/** Read gzip output as UTF-8 text with a byte limit before buffering it. */
export async function decompressGzipText(bytes: Uint8Array, limit: number): Promise<string> {
    return new TextDecoder().decode(await decompressGzipBytes(bytes, limit));
}
