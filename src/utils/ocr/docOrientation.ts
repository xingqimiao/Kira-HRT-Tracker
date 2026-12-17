/**
 * Document orientation classification (0 / 90 / 180 / 270 deg) using
 * PP-LCNet_x1_0_doc_ori via ONNX Runtime Web, plus upright rotation.
 */
import * as ort from 'onnxruntime-web/wasm';
import { createImage } from './cropImage';
import { isNativeApp } from '../native/platform';
import { readOrientationModelBytes } from './ocrModels';

const INPUT_SIZE = 224;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];
// PP-LCNet_x1_0_doc_ori classes: 0 -> 0 deg, 1 -> 90 deg, 2 -> 180 deg, 3 -> 270 deg.
// Clockwise rotation needed to bring the document upright:
const FIX_ROTATE_CW = [0, 270, 180, 90] as const;

let oriSessionPromise: Promise<ort.InferenceSession> | null = null;
let oriSessionKey = '';

async function getOriSession(base?: string): Promise<ort.InferenceSession> {
    const effectiveBase = base ?? (isNativeApp() ? 'https://hrt.kiramyao.com/ocr/' : '/ocr/');
    if (oriSessionPromise && oriSessionKey === effectiveBase) return oriSessionPromise;
    oriSessionKey = effectiveBase;
    oriSessionPromise = (async () => {
        ort.env.wasm.wasmPaths = effectiveBase;
        ort.env.wasm.numThreads = 1;

        const nativeBytes = base ? null : readOrientationModelBytes();
        if (nativeBytes) {
            return ort.InferenceSession.create(nativeBytes);
        }
        return ort.InferenceSession.create(`${effectiveBase}doc_ori.onnx`);
    })().catch((err) => {
        oriSessionPromise = null;
        oriSessionKey = '';
        throw err;
    });
    return oriSessionPromise;
}

/**
 * Release the cached ONNX orientation session (e.g. before loading native VLM weights).
 */
export async function releaseOrientationSession(): Promise<void> {
    const pending = oriSessionPromise;
    oriSessionPromise = null;
    oriSessionKey = '';
    if (!pending) return;
    try {
        const session = await Promise.race([
            pending,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000)),
        ]);
        const releaseFn = (session as unknown as { release?: () => Promise<void> } | null)?.release;
        if (releaseFn) {
            await Promise.race([
                releaseFn.call(session),
                new Promise<void>((resolve) => setTimeout(resolve, 1000)),
            ]);
        }
    } catch {
        // Ignore cleanup errors.
    }
}

function sampleSquareBilinear(
    src: Uint8ClampedArray | Uint8Array,
    srcW: number,
    srcH: number,
    dstSize: number,
): Float32Array {
    const plane = dstSize * dstSize;
    const tensorData = new Float32Array(plane * 3);
    const xRatio = srcW / dstSize;
    const yRatio = srcH / dstSize;

    for (let dy = 0; dy < dstSize; dy += 1) {
        let sy = (dy + 0.5) * yRatio - 0.5;
        sy = sy < 0 ? 0 : sy > srcH - 1 ? srcH - 1 : sy;
        const y1 = Math.floor(sy);
        const y2 = Math.min(srcH - 1, y1 + 1);
        const wy = sy - y1;

        for (let dx = 0; dx < dstSize; dx += 1) {
            let sx = (dx + 0.5) * xRatio - 0.5;
            sx = sx < 0 ? 0 : sx > srcW - 1 ? srcW - 1 : sx;
            const x1 = Math.floor(sx);
            const x2 = Math.min(srcW - 1, x1 + 1);
            const wx = sx - x1;

            const i11 = (y1 * srcW + x1) * 4;
            const i12 = (y1 * srcW + x2) * 4;
            const i21 = (y2 * srcW + x1) * 4;
            const i22 = (y2 * srcW + x2) * 4;
            const p = dy * dstSize + dx;

            for (let c = 0; c < 3; c += 1) {
                const top = src[i11 + c] + (src[i12 + c] - src[i11 + c]) * wx;
                const bottom = src[i21 + c] + (src[i22 + c] - src[i21 + c]) * wx;
                const val = (top + (bottom - top) * wy) / 255;
                tensorData[c * plane + p] = (val - MEAN[c]) / STD[c];
            }
        }
    }
    return tensorData;
}

/**
 * Pure pixel-buffer orientation detector (usable in both browser and Node headless checks).
 * Returns clockwise degrees (0 | 90 | 180 | 270) required to rotate the image upright.
 */
export async function detectOrientationFromRgba(
    rgba: Uint8ClampedArray | Uint8Array,
    width: number,
    height: number,
    base?: string,
): Promise<0 | 90 | 180 | 270> {
    const tensorData = sampleSquareBilinear(rgba, width, height, INPUT_SIZE);
    const session = await getOriSession(base);
    const input = new ort.Tensor('float32', tensorData, [1, 3, INPUT_SIZE, INPUT_SIZE]);
    const out = await session.run({ [session.inputNames[0]]: input });
    const logits = out[session.outputNames[0]].data as Float32Array;

    let bestIdx = 0;
    let bestVal = -Infinity;
    for (let i = 0; i < Math.min(4, logits.length); i += 1) {
        if (logits[i] > bestVal) {
            bestVal = logits[i];
            bestIdx = i;
        }
    }
    return FIX_ROTATE_CW[bestIdx] ?? 0;
}

/**
 * Return clockwise degrees (0 | 90 | 180 | 270) required to rotate the image upright.
 */
export async function detectDocumentOrientation(dataUrl: string): Promise<0 | 90 | 180 | 270> {
    const img = await createImage(dataUrl);
    const canvas = document.createElement('canvas');
    canvas.width = INPUT_SIZE;
    canvas.height = INPUT_SIZE;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return 0;

    ctx.drawImage(img, 0, 0, INPUT_SIZE, INPUT_SIZE);
    const rgba = ctx.getImageData(0, 0, INPUT_SIZE, INPUT_SIZE).data;
    return detectOrientationFromRgba(rgba, INPUT_SIZE, INPUT_SIZE);
}

/**
 * Rotate a data URL clockwise by any angle in degrees, upscale small images
 * up to 3x (matching LabScan's original MAX_UPSCALE=3 / MAX_EDGE=2400 logic),
 * and re-encode as JPEG 0.95 for crisp PP-OCRv6 reading.
 */
export async function normalizeAndRotateImage(
    dataUrl: string,
    cwDegrees: number,
    maxEdge = 2400,
    maxUpscale = 3,
): Promise<string> {
    const img = await createImage(dataUrl);
    const longest = Math.max(img.width, img.height);
    const scale = maxUpscale > 1 && longest < maxEdge / maxUpscale
        ? Math.min(maxUpscale, maxEdge / longest)
        : Math.min(1, maxEdge / longest);
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));

    const rad = (cwDegrees * Math.PI) / 180;
    const cos = Math.abs(Math.cos(rad));
    const sin = Math.abs(Math.sin(rad));

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * cos + h * sin));
    canvas.height = Math.max(1, Math.round(w * sin + h * cos));

    const ctx = canvas.getContext('2d');
    if (!ctx) return dataUrl;

    ctx.fillStyle = '#F5F5F5';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    ctx.save();
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate(rad);
    ctx.drawImage(img, -w / 2, -h / 2, w, h);
    ctx.restore();

    return canvas.toDataURL('image/jpeg', 0.95);
}
