/**
 * Bridge wrapper for Android native offline OCR models:
 * PP-LCNet_x1_0_doc_ori (orientation) + PP-OCRv6 (det + rec + dict).
 */

export type OcrModelFileKey = 'ori' | 'det' | 'rec' | 'dict';

export interface OcrModelFileStatus {
    key: OcrModelFileKey;
    fileName: string;
    sizeBytes: number;
    installed: boolean;
}

export interface OcrModelStatus {
    supported: boolean;
    installed: boolean;
    downloading: boolean;
    requiredBytes: number;
    installedBytes: number;
    freeStorageBytes: number;
    totalRamMb: number;
    nativeEngineReady: boolean;
    files: OcrModelFileStatus[];
}

export interface OcrDownloadEvent {
    phase: 'downloading' | 'verifying' | 'done' | 'error' | 'cancelled';
    fileKey?: OcrModelFileKey;
    fileName?: string;
    fileIndex?: number;
    fileCount?: number;
    fileDownloaded?: number;
    fileTotal?: number;
    overallDownloaded?: number;
    overallTotal?: number;
    error?: string;
}

interface HrtOcrNativeBridge {
    getStatus?: () => string;
    startDownload?: () => void;
    cancelDownload?: () => void;
    deleteModels?: () => boolean;
    cleanupLegacyCache?: () => void;
    readOrientationModelBase64?: () => string | null;
    readModelBase64?: (fileName: string) => string | null;
    readModelText?: (fileName: string) => string | null;
}

function getBridge(): HrtOcrNativeBridge | undefined {
    if (typeof window === 'undefined') return undefined;
    return (window as unknown as { HrtOcr?: HrtOcrNativeBridge }).HrtOcr;
}

export const DEFAULT_OCR_REQUIRED_BYTES = 6_788_069 + 9_880_512 + 21_159_378 + 74_949;

export function getOcrModelStatus(): OcrModelStatus {
    const bridge = getBridge();
    if (!bridge?.getStatus) {
        return {
            supported: false,
            installed: false,
            downloading: false,
            requiredBytes: DEFAULT_OCR_REQUIRED_BYTES,
            installedBytes: 0,
            freeStorageBytes: 0,
            totalRamMb: 0,
            nativeEngineReady: false,
            files: [],
        };
    }
    try {
        const parsed = JSON.parse(bridge.getStatus()) as Omit<OcrModelStatus, 'supported'>;
        return { supported: true, ...parsed };
    } catch {
        return {
            supported: false,
            installed: false,
            downloading: false,
            requiredBytes: DEFAULT_OCR_REQUIRED_BYTES,
            installedBytes: 0,
            freeStorageBytes: 0,
            totalRamMb: 0,
            nativeEngineReady: false,
            files: [],
        };
    }
}

export function startOcrModelDownload(): boolean {
    const bridge = getBridge();
    if (!bridge?.startDownload) return false;
    bridge.startDownload();
    return true;
}

export function cancelOcrModelDownload(): void {
    getBridge()?.cancelDownload?.();
}

export function deleteOcrModels(): boolean {
    const bridge = getBridge();
    if (!bridge?.deleteModels) return false;
    return bridge.deleteModels();
}

export function readOrientationModelBytes(): Uint8Array | null {
    const b64 = getBridge()?.readOrientationModelBase64?.();
    if (!b64) return null;
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
}

export function readNativeModelBytes(fileName: string): Uint8Array | null {
    const b64 = getBridge()?.readModelBase64?.(fileName);
    if (!b64) return null;
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
}

export function readNativeModelText(fileName: string): string | null {
    const txt = getBridge()?.readModelText?.(fileName);
    return typeof txt === 'string' && txt.length > 0 ? txt : null;
}

/**
 * Remove retired PaddleOCR-VL / old PP-OCR caches on Android native.
 */
export async function cleanupLegacyPpocrCache(): Promise<void> {
    const bridge = getBridge();
    if (!bridge?.cleanupLegacyCache) return;

    try {
        bridge.cleanupLegacyCache();
    } catch {
        // Ignore bridge errors.
    }

    if (typeof window === 'undefined' || !('caches' in window)) return;
    try {
        const names = await caches.keys();
        const legacyNames = names.filter((n) => n.startsWith('ocr-assets-'));
        await Promise.all(legacyNames.map((n) => caches.delete(n)));
    } catch {
        // Cache Storage unavailable or restricted.
    }
}

export function formatBytesMb(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
    const gb = bytes / (1024 * 1024 * 1024);
    if (gb >= 1) return `${gb.toFixed(2)} GB`;
    const mb = bytes / (1024 * 1024);
    return `${mb.toFixed(1)} MB`;
}
