/**
 * PP-OCRv6 text recognition, run locally through ONNX Runtime Web.
 *
 * Replaces tesseract.js. Pure DOM-free: it takes raw RGBA pixels and returns text,
 * so the exact same code runs in the browser and in the headless harness that
 * measures it (scripts/check-ocr-engine.mjs). Nothing here touches 'document',
 * 'canvas' or 'Image' — the caller supplies pixels.
 *
 * ── The two models, and what each one is for ─────────────────────────────────
 *
 * PP-OCR is a two-stage pipeline, which is not how tesseract worked:
 *
 *   1. **det** — a DB (Differentiable Binarisation) network finds *text regions*.
 *      Input is the whole page; output is a per-pixel probability map.
 *   2. **rec** — a CRNN-style recogniser reads one *line* at a time. Input is a
 *      48-pixel-tall crop; output is a per-timestep class distribution, decoded
 *      with CTC.
 *
 * Splitting recognition per line is the point rather than a nuisance: the parser
 * this feeds (src/utils/ocrParse.ts) is line-oriented, and a detector gives us the
 * line structure geometrically instead of hoping a whole-page reader got it right.
 * See rowsFromBoxes for the one place that needs care.
 *
 * ── Where the parameters come from ───────────────────────────────────────────
 *
 * Every number below is copied from the models' own 'inference.yml' (downloaded by
 * scripts/sync-ocr-assets.mjs) rather than guessed from a blog post. The
 * preprocessing order matters and is the thing that is easy to get subtly wrong:
 *
 *   - PaddleOCR decodes with 'img_mode: BGR', so channel 0 is blue. The ImageNet
 *     mean/std are then applied *to those BGR channels* — the mean 0.485 lands on
 *     blue. That looks like a bug in PaddleOCR and it is not our place to fix it:
 *     the weights were trained with it, so we reproduce it exactly.
 *   - The recogniser normalises to [-1, 1] and right-pads with zeros, i.e. padding
 *     of mid-grey, not white.
 */

import * as ort from 'onnxruntime-web/wasm'
import type { OcrModelTier } from '../../../logic'
import { isNativeApp } from '../native/platform'
import { readNativeModelBytes, readNativeModelText } from './ocrModels'

/**
 * Where the self-hosted assets live.
 *
 * On the web this is same-origin, served from the deploy's `/ocr/` directory. In
 * the native app that directory is *not* bundled — the two models and the ORT
 * runtime are ~44 MB, and shipping them inside the APK would roughly double it for
 * a feature most users never open. The app fetches them from the project's origin on
 * first scan instead (kept in the webview's HTTP cache afterwards). The web deploy
 * serves the same files, so the bytes are identical either way; only the base
 * differs. `options.base` still overrides both, for the headless harness.
 */
const WEB_BASE = '/ocr/'
const NATIVE_BASE = 'https://hrt.kiramyao.com/ocr/'
const DEFAULT_BASE = isNativeApp() ? NATIVE_BASE : WEB_BASE

/**
 * Asset file names per model tier.
 *
 * One entry, because there is one tier. Kept as a map rather than collapsed to a
 * constant so the file names sit next to the tier name the caller passes, and so a
 * second tier could be added here without touching the loader.
 */
const TIER_FILES: Record<OcrModelTier, { det: string; rec: string; dict: string }> = {
    small: { det: 'small_det.onnx', rec: 'small_rec.onnx', dict: 'small_dict.txt' },
}

/**
 * The DB detector's post-processing constants, from the det model's 'inference.yml'.
 * 'unclipRatio' grows a text region's box outward before cropping, because the
 * network predicts a *shrunk* region: cropping the raw box would clip the first and
 * last glyph.
 */
const DET_LIMIT_SIDE = 960
const DET_THRESH = 0.2
const DET_BOX_THRESH = 0.45
const DET_UNCLIP_RATIO = 1.4
const DET_MIN_SIZE = 3

/** ImageNet normalisation, applied in BGR order to match PaddleOCR's DecodeImage. */
const DET_MEAN = [0.485, 0.456, 0.406]
const DET_STD = [0.229, 0.224, 0.225]

/** The recogniser's fixed input geometry, from the rec model's 'inference.yml'. */
const REC_HEIGHT = 48
/**
 * PaddleOCR pads every batch-1 crop to at least this width before running the
 * recogniser. It is not a model constraint — the graph is dynamic in width — but it
 * is what the release was evaluated with. Kept for fidelity.
 */
const REC_MIN_WIDTH = 320

/** What the engine needs from the caller: decoded pixels and a progress channel. */
export interface OcrOptions {
    /** Asset directory, same-origin. Overridden only by the headless harness. */
    base?: string
    /** Called with 0..1 as the pipeline advances. */
    onProgress?: (fraction: number) => void
    /**
     * Which model pair to load. Defaults to the only tier there is; the option
     * survives so a caller can be explicit and so a second tier needs no change here.
     */
    tier?: OcrModelTier
}

// ── the models, loaded once per page ─────────────────────────────────────────

/**
 * Sessions are memoised for the lifetime of the module, not per scan.
 *
 * They are the expensive part — two graphs and a WASM heap — and a user who scans
 * one report often scans another. The URL is part of the key so the harness can
 * point the engine at a different asset directory without poisoning the cache.
 *
 * 'ponytail:' a module-level cache means the heap is never released until the tab
 * closes. Bounded today by one tier's two models — switching tier replaces the
 * sessions rather than holding both — and never grows. If more than one tier is
 * ever kept resident, evict by key instead.
 */
let loaded: Promise<{ det: ort.InferenceSession; rec: ort.InferenceSession; dict: string[] }> | null = null
let loadedKey = ''

async function loadModels(base: string, tier: OcrModelTier, useNativeCache: boolean) {
    // The key includes the tier: switching tiers must load the other pair rather
    // than reuse the sessions already in hand.
    const key = base + '|' + tier + (useNativeCache ? '|native' : '')
    if (loaded && loadedKey === key) return loaded
    loadedKey = key
    const files = TIER_FILES[tier]
    const pending = (async () => {
        // 1. Tell ORT where its own runtime lives. The default is a CDN URL, and a
        //    CDN request here would break the app's offline promise — so the path is
        //    always explicit, exactly as it was for tesseract's core.
        //
        //    The wasm backend is the only one configured. WebGPU would need a second,
        //    28 MB .jsep.wasm plus an adapter most phones do not expose, and these
        //    models are small enough that WASM is not the bottleneck.
        ort.env.wasm.wasmPaths = base
        // 1 thread = no SharedArrayBuffer, so no COOP/COEP requirement on the host.
        ort.env.wasm.numThreads = 1

        const detLocal = useNativeCache ? readNativeModelBytes(files.det) : null
        const recLocal = useNativeCache ? readNativeModelBytes(files.rec) : null
        const dictLocal = useNativeCache ? readNativeModelText(files.dict) : null

        const [det, rec, dictText] = await Promise.all([
            detLocal ? ort.InferenceSession.create(detLocal) : ort.InferenceSession.create(base + files.det),
            recLocal ? ort.InferenceSession.create(recLocal) : ort.InferenceSession.create(base + files.rec),
            dictLocal !== null
                ? Promise.resolve(dictLocal)
                : fetch(base + files.dict).then((r) => {
                    // A missing asset must fail here rather than be decoded as text. The
                    // deployed host answers an unknown path under a known prefix with the
                    // SPA shell and a 200, which is how tesseract.js once "loaded" a
                    // language model that was really an HTML page.
                    if (!r.ok || /text\/html/i.test(r.headers.get('content-type') ?? '')) {
                        throw new Error('OCR dictionary missing at ' + base + files.dict)
                    }
                    return r.text()
                }),
        ])

        // One entry per class, index 0 is the CTC blank. Written that way by
        // scripts/sync-ocr-assets.mjs from the model's own inference.yml, so the
        // first line is empty by construction.
        const dict = dictText.split('\n')

        // The decoder is a lookup into this array, so a length mismatch would not
        // throw — it would silently shift every character by one. Refuse instead.
        const classes = await recClassCount(rec)
        if (classes !== dict.length) {
            throw new Error(
                'OCR dictionary has ' + dict.length + ' entries but ' + files.rec + ' emits ' + classes + ' classes',
            )
        }
        return { det, rec, dict }
    })()
    // A failed load must not be cached, or the retry after a flaky first attempt
    // would keep failing for the rest of the session.
    loaded = pending.catch((error) => {
        loaded = null
        loadedKey = ''
        throw error
    })
    return loaded
}

/**
 * The recogniser's class count, measured by running it once on a blank crop.
 *
 * Read from the model rather than hard-coded, because it is the number the CTC
 * lookup depends on: it is what decides whether the dictionary lines up with the
 * model's output. ONNX Runtime Web exposes no shape metadata, so the only way to
 * ask the model is to run it — which costs one short forward pass, once per page.
 */
async function recClassCount(session: ort.InferenceSession): Promise<number> {
    const width = 160
    const probe = new ort.Tensor('float32', new Float32Array(3 * REC_HEIGHT * width), [
        1, 3, REC_HEIGHT, width,
    ])
    const out = await session.run({ [session.inputNames[0]]: probe })
    const dims = out[session.outputNames[0]].dims
    const classes = Number(dims[dims.length - 1])
    if (!Number.isFinite(classes) || classes <= 0) {
        throw new Error('cannot read the OCR class count from the recognition model')
    }
    return classes
}

// ── pixels ───────────────────────────────────────────────────────────────────

/**
 * Bilinear-read a rectangle of an RGBA buffer into a new RGBA buffer of any size.
 *
 * Resizing and cropping are the same operation with different source rectangles,
 * which is why this is one function and not two. Bilinear rather than nearest
 * because the detector's input is much smaller than the page: nearest-neighbour
 * downsampling of a page of 12 px text drops whole strokes and the detector then
 * finds nothing to read. (A plain bilinear with no anti-alias pass, which is the
 * known ceiling here; PaddleOCR uses cv2.INTER_LINEAR, the same idea.)
 */
function sampleRect(
    src: Uint8ClampedArray | Uint8Array,
    srcW: number,
    srcH: number,
    x0: number,
    y0: number,
    cropW: number,
    cropH: number,
    dstW: number,
    dstH: number,
): Uint8ClampedArray {
    const out = new Uint8ClampedArray(dstW * dstH * 4)
    const xRatio = cropW / dstW
    const yRatio = cropH / dstH
    for (let dy = 0; dy < dstH; dy++) {
        // Pixel-centre sampling: (dy + 0.5) maps to the middle of the destination
        // pixel, then back into source space. Sampling from the corner instead
        // shifts the whole image by half a pixel per axis.
        let sy = y0 + (dy + 0.5) * yRatio - 0.5
        sy = sy < 0 ? 0 : sy > srcH - 1 ? srcH - 1 : sy
        const y1 = Math.floor(sy)
        const y2 = Math.min(srcH - 1, y1 + 1)
        const wy = sy - y1
        for (let dx = 0; dx < dstW; dx++) {
            let sx = x0 + (dx + 0.5) * xRatio - 0.5
            sx = sx < 0 ? 0 : sx > srcW - 1 ? srcW - 1 : sx
            const x1 = Math.floor(sx)
            const x2 = Math.min(srcW - 1, x1 + 1)
            const wx = sx - x1

            const i11 = (y1 * srcW + x1) * 4
            const i12 = (y1 * srcW + x2) * 4
            const i21 = (y2 * srcW + x1) * 4
            const i22 = (y2 * srcW + x2) * 4
            const o = (dy * dstW + dx) * 4
            for (let c = 0; c < 3; c++) {
                const top = src[i11 + c] + (src[i12 + c] - src[i11 + c]) * wx
                const bottom = src[i21 + c] + (src[i22 + c] - src[i21 + c]) * wx
                out[o + c] = top + (bottom - top) * wy
            }
            out[o + 3] = 255
        }
    }
    return out
}

/** The detector's input tensor: NCHW float, BGR, ImageNet-normalised, /255. */
function detTensor(rgba: Uint8ClampedArray, width: number, height: number): ort.Tensor {
    const plane = width * height
    const data = new Float32Array(plane * 3)
    for (let p = 0; p < plane; p++) {
        const s = p * 4
        // B, G, R — see the header note on DecodeImage.
        data[p] = (rgba[s + 2] / 255 - DET_MEAN[0]) / DET_STD[0]
        data[plane + p] = (rgba[s + 1] / 255 - DET_MEAN[1]) / DET_STD[1]
        data[plane * 2 + p] = (rgba[s] / 255 - DET_MEAN[2]) / DET_STD[2]
    }
    return new ort.Tensor('float32', data, [1, 3, height, width])
}

/**
 * The recogniser's input tensor: NCHW float in [-1, 1], BGR, right-padded with 0.
 *
 * `rgba` holds the crop resized to its true aspect ratio (`validW × height`), and
 * `width` (>= `validW`, multiple of 8, at least REC_MIN_WIDTH) is the padded
 * tensor width. Columns x >= validW remain 0.0 (mid-grey padding), matching
 * PaddleOCR's RecResizeImg instead of stretching short crops horizontally.
 */
function recTensor(rgba: Uint8ClampedArray, validW: number, width: number, height: number): ort.Tensor {
    const plane = width * height
    const data = new Float32Array(plane * 3)
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < validW; x++) {
            const s = (y * validW + x) * 4
            const p = y * width + x
            data[p] = rgba[s + 2] / 127.5 - 1
            data[plane + p] = rgba[s + 1] / 127.5 - 1
            data[plane * 2 + p] = rgba[s] / 127.5 - 1
        }
    }
    return new ort.Tensor('float32', data, [1, 3, height, width])
}

// ── detection ────────────────────────────────────────────────────────────────

/** An axis-aligned box in original-image pixels, plus its detector confidence. */
export interface Region {
    x0: number
    y0: number
    x1: number
    y1: number
    score: number
}

/**
 * Text regions out of the detector's probability map.
 *
 * A deliberate simplification of PaddleOCR's DBPostProcess. Upstream
 * threshold-binarises the map, traces contours with OpenCV, takes each contour's
 * *minimum-area rotated rectangle*, and expands it with a polygon offset
 * (pyclipper). None of that is available here, and none of it is needed for a
 * photographed lab report:
 *
 *   - **Axis-aligned boxes instead of rotated rectangles.** A rotated rect exists to
 *     follow a perspective-distorted line. Reports are photographed near-flat and a
 *     skewed line still reads; an axis-aligned box just includes a little more paper.
 *   - **Flood fill instead of contour tracing.** Same connected components, no
 *     geometry library, and it is exact rather than approximated.
 *   - **A uniform expansion instead of a true offset.** For a rectangle,
 *     pyclipper's offset by d is exactly a rectangle grown by d on each side, and
 *     PaddleOCR's d is area * unclip_ratio / perimeter — the same formula below.
 *     Rounded corners are the only thing lost.
 *
 * 'ponytail:' no rotation support. Upgrade path is a minimum-area rectangle over
 * each component's pixel list, which this could collect cheaply.
 */
export function detectRegions(
    prob: Float32Array,
    width: number,
    height: number,
    scaleX: number,
    scaleY: number = scaleX,
): Region[] {
    const seen = new Uint8Array(width * height)
    const regions: Region[] = []
    const stack: number[] = []

    for (let start = 0; start < prob.length; start++) {
        if (seen[start] || prob[start] <= DET_THRESH) continue
        stack.length = 0
        stack.push(start)
        seen[start] = 1

        let x0 = width
        let y0 = height
        let x1 = -1
        let y1 = -1

        while (stack.length > 0) {
            const p = stack.pop() as number
            const x = p % width
            const y = (p - x) / width
            if (x < x0) x0 = x
            if (x > x1) x1 = x
            if (y < y0) y0 = y
            if (y > y1) y1 = y

            // 8-connected: a thin stroke's binarised pixels diagonal-step.
            for (let dy = -1; dy <= 1; dy++) {
                const ny = y + dy
                if (ny < 0 || ny >= height) continue
                for (let dx = -1; dx <= 1; dx++) {
                    const nx = x + dx
                    if (nx < 0 || nx >= width) continue
                    const q = ny * width + nx
                    if (!seen[q] && prob[q] > DET_THRESH) {
                        seen[q] = 1
                        stack.push(q)
                    }
                }
            }
        }

        const w = x1 - x0 + 1
        const h = y1 - y0 + 1
        if (w < DET_MIN_SIZE || h < DET_MIN_SIZE) continue

        // PaddleOCR scores a box by the mean of the probability map over the whole
        // box rather than over the component, so a component that occupies a small
        // part of its own box is penalised. That is what rejects background texture.
        let boxSum = 0
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) boxSum += prob[y * width + x]
        }
        const score = boxSum / (w * h)
        if (score < DET_BOX_THRESH) continue

        // The detector predicts text regions *smaller* than the text, so grow the
        // box back out by the distance an area-preserving offset would use, keeping
        // vertical growth tighter so adjacent dense table rows do not bleed together.
        const grow = (w * h * DET_UNCLIP_RATIO) / (2 * (w + h))
        const growY = grow * 0.75
        regions.push({
            x0: Math.max(0, (x0 - grow) / scaleX),
            y0: Math.max(0, (y0 - growY) / scaleY),
            x1: (x1 + 1 + grow) / scaleX,
            y1: (y1 + 1 + growY) / scaleY,
            score,
        })
    }
    return regions
}

/**
 * Estimate dominant clockwise text-line skew in [-45, 45] degrees from a DB
 * probability map using per-component 2x2 PCA moments.
 */
export function estimateSkewDegrees(
    prob: Float32Array,
    width: number,
    height: number,
): number {
    const seen = new Uint8Array(width * height)
    const stack: number[] = []
    const samples: { deg: number; weight: number }[] = []

    for (let start = 0; start < prob.length; start++) {
        if (seen[start] || prob[start] <= DET_THRESH) continue
        stack.length = 0
        stack.push(start)
        seen[start] = 1

        let x0 = width
        let y0 = height
        let x1 = -1
        let y1 = -1
        let n = 0
        let sumX = 0
        let sumY = 0
        let sumXX = 0
        let sumYY = 0
        let sumXY = 0

        while (stack.length > 0) {
            const p = stack.pop() as number
            const x = p % width
            const y = (p - x) / width
            if (x < x0) x0 = x
            if (x > x1) x1 = x
            if (y < y0) y0 = y
            if (y > y1) y1 = y
            n++
            sumX += x
            sumY += y
            sumXX += x * x
            sumYY += y * y
            sumXY += x * y

            for (let dy = -1; dy <= 1; dy++) {
                const ny = y + dy
                if (ny < 0 || ny >= height) continue
                for (let dx = -1; dx <= 1; dx++) {
                    const nx = x + dx
                    if (nx < 0 || nx >= width) continue
                    const q = ny * width + nx
                    if (!seen[q] && prob[q] > DET_THRESH) {
                        seen[q] = 1
                        stack.push(q)
                    }
                }
            }
        }

        const w = x1 - x0 + 1
        const h = y1 - y0 + 1
        if (w < DET_MIN_SIZE || h < DET_MIN_SIZE || n < 16) continue

        let boxSum = 0
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) boxSum += prob[y * width + x]
        }
        if (boxSum / (w * h) < DET_BOX_THRESH) continue

        const meanX = sumX / n
        const meanY = sumY / n
        const mu20 = sumXX / n - meanX * meanX
        const mu02 = sumYY / n - meanY * meanY
        const mu11 = sumXY / n - meanX * meanY
        const trace = mu20 + mu02
        const diff = mu20 - mu02
        const disc = Math.sqrt(diff * diff + 4 * mu11 * mu11)
        const lambda1 = 0.5 * (trace + disc)
        const lambda2 = Math.max(1e-6, 0.5 * (trace - disc))
        const aspect = Math.sqrt(lambda1 / lambda2)
        if (aspect < 3.2 || Math.sqrt(lambda1) < 6) continue

        const deg = 0.5 * Math.atan2(2 * mu11, diff) * (180 / Math.PI)
        if (Math.abs(deg) <= 45) {
            samples.push({ deg, weight: lambda1 * Math.min(aspect, 10) })
        }
    }

    if (samples.length < 3) return 0
    // 0.5-degree binned weighted mode with +-1.5 deg triangular smoothing so a dominant
    // tilted document wins cleanly over background clutter (e.g. a horizontal keyboard).
    const bins = new Float64Array(181)
    for (const s of samples) {
        const b = Math.min(180, Math.max(0, Math.round((s.deg + 45) * 2)))
        bins[b] += s.weight
    }
    const kernel = [0.25, 0.5, 0.75, 1.0, 0.75, 0.5, 0.25]
    let bestBin = 90
    let bestScore = -1
    for (let b = 0; b <= 180; b++) {
        let score = 0
        for (let k = -3; k <= 3; k++) {
            const idx = b + k
            if (idx >= 0 && idx <= 180) score += bins[idx] * kernel[k + 3]
        }
        if (score > bestScore) {
            bestScore = score
            bestBin = b
        }
    }
    const peakDeg = bestBin / 2 - 45
    let wSum = 0
    let degSum = 0
    for (const s of samples) {
        if (Math.abs(s.deg - peakDeg) <= 2.5) {
            wSum += s.weight
            degSum += s.deg * s.weight
        }
    }
    return wSum > 0 ? degSum / wSum : peakDeg
}

/** Run the cached DB detector and return dominant clockwise text skew in degrees. */
export async function detectSkewDegrees(
    rgba: Uint8ClampedArray | Uint8Array,
    width: number,
    height: number,
    options: OcrOptions = {},
): Promise<number> {
    const base = options.base ?? DEFAULT_BASE
    const tier: OcrModelTier = options.tier ?? 'small'
    const { det } = await loadModels(base, tier, !options.base)

    const scale = Math.min(1, DET_LIMIT_SIDE / Math.max(width, height))
    const detW = Math.max(32, Math.round((width * scale) / 32) * 32)
    const detH = Math.max(32, Math.round((height * scale) / 32) * 32)
    const page = sampleRect(rgba, width, height, 0, 0, width, height, detW, detH)

    const detOut = await det.run({ [det.inputNames[0]]: detTensor(page, detW, detH) })
    const map = detOut[det.outputNames[0]]
    const mapW = Number(map.dims[map.dims.length - 1])
    const mapH = Number(map.dims[map.dims.length - 2])
    return estimateSkewDegrees(map.data as Float32Array, mapW, mapH)
}

/**
 * Group detected boxes into reading-order rows.
 *
 * This is the one piece of geometry the pipeline cannot skip, and it is where
 * "join the boxes with newlines" would go wrong if taken literally. A detector sees
 * a table row as several boxes — 雌二醇, 396.53, <143 and pmol/L are separated by
 * the page's column gaps — and the parser reads one line at a time, so a newline
 * between a label and its own value is not line structure, it is data loss. Boxes
 * that overlap vertically are joined with a space; only a change of line becomes a
 * newline.
 *
 * The test is deliberately conservative — half the shorter box's height must
 * overlap — so a mis-grouping needs the rows to genuinely interleave. Over-merging
 * two rows would put one row's value beside the other row's label, which is exactly
 * the failure the parser's bounded label window exists to catch.
 */
export function rowsFromBoxes(regions: Region[]): Region[][] {
    if (regions.length === 0) return []
    const heights = regions.map((r) => r.y1 - r.y0).sort((a, b) => a - b)
    const medianH = heights[Math.floor(heights.length / 2)] || 16

    // Vertical strips (e.g. a column of row indices `1..6` merged by the detector)
    // span multiple lines and must not bridge separate horizontal rows together.
    const normal: Region[] = []
    const tall: Region[] = []
    for (const r of regions) {
        const w = r.x1 - r.x0
        const h = r.y1 - r.y0
        if (h > medianH * 2.1 && h > w * 1.4) tall.push(r)
        else normal.push(r)
    }

    // Chain left-to-right comparing each box against each row's rightmost box so
    // slight page tilt across wide tables stays aligned per row.
    const byLeft = [...normal].sort((a, b) => a.x0 - b.x0)
    const rows: Region[][] = []
    for (const box of byLeft) {
        const height = box.y1 - box.y0
        const centre = (box.y0 + box.y1) / 2
        let bestRow: Region[] | null = null
        let bestDist = Infinity

        for (const candidate of rows) {
            const last = candidate[candidate.length - 1]
            const lastH = last.y1 - last.y0
            const lastCentre = (last.y0 + last.y1) / 2
            const overlap = Math.min(last.y1, box.y1) - Math.max(last.y0, box.y0)
            const minH = Math.min(height, lastH)
            const dist = Math.abs(centre - lastCentre)

            // Same horizontal column stacked vertically must not merge into one row.
            const xOverlap = Math.min(last.x1, box.x1) - Math.max(last.x0, box.x0)
            const minW = Math.min(last.x1 - last.x0, box.x1 - box.x0)
            if (xOverlap > 0.5 * minW && dist > 0.4 * Math.max(height, lastH)) continue

            if (overlap > 0.45 * minH && dist < Math.max(height, lastH) && dist < bestDist) {
                bestDist = dist
                bestRow = candidate
            }
        }
        if (bestRow) bestRow.push(box)
        else rows.push([box])
    }

    for (const r of tall) rows.push([r])
    rows.sort((a, b) => {
        const ay = a.reduce((s, r) => s + (r.y0 + r.y1) / 2, 0) / a.length
        const by = b.reduce((s, r) => s + (r.y0 + r.y1) / 2, 0) / b.length
        return ay - by
    })
    return rows
}

// ── recognition ──────────────────────────────────────────────────────────────

/** Greedy CTC decode: drop the blank class, then collapse runs of one class. */
export function ctcDecode(
    logits: Float32Array,
    steps: number,
    classes: number,
    dict: string[],
): string {
    let out = ''
    let previous = -1
    for (let t = 0; t < steps; t++) {
        let best = 0
        let bestScore = -Infinity
        const offset = t * classes
        for (let c = 0; c < classes; c++) {
            const score = logits[offset + c]
            if (score > bestScore) {
                bestScore = score
                best = c
            }
        }
        // Index 0 is the blank. A repeated class is one glyph emitted over several
        // timesteps, not two glyphs — the same collapse PaddleOCR's CTCLabelDecode
        // does before it looks anything up.
        if (best !== 0 && best !== previous) out += dict[best] ?? ''
        previous = best
    }
    return out
}

/** Recognise one cropped line. */
async function readBox(
    session: ort.InferenceSession,
    dict: string[],
    rgba: Uint8ClampedArray | Uint8Array,
    srcW: number,
    srcH: number,
    box: Region,
): Promise<string> {
    const x0 = Math.max(0, Math.floor(box.x0))
    const y0 = Math.max(0, Math.floor(box.y0))
    const x1 = Math.min(srcW, Math.ceil(box.x1))
    const y1 = Math.min(srcH, Math.ceil(box.y1))
    const cropW = Math.max(1, x1 - x0)
    const cropH = Math.max(1, y1 - y0)

    const validW = Math.max(1, Math.ceil((REC_HEIGHT * cropW) / cropH))
    const width = Math.max(REC_MIN_WIDTH, Math.ceil(validW / 8) * 8)

    const crop = sampleRect(rgba, srcW, srcH, x0, y0, cropW, cropH, validW, REC_HEIGHT)
    const result = await session.run({ [session.inputNames[0]]: recTensor(crop, validW, width, REC_HEIGHT) })
    const output = result[session.outputNames[0]]
    const dims = output.dims
    return ctcDecode(
        output.data as Float32Array,
        Number(dims[1]),
        Number(dims[2]),
        dict,
    )
}

// ── the pipeline ─────────────────────────────────────────────────────────────

/** One detected visual row, and the text read from it. */
export interface OcrRow {
    /**
     * Every box on the row, left to right.
     *
     * In the pixel space of the buffer handed to 'recognizePage' — the same
     * 'width'/'height' the caller passed in, not the detector's downscaled input.
     * 'detectRegions' already divided the map coordinates back out by 'mapW/width',
     * so nothing here is in model space. A caller drawing these over a preview
     * scales by 'page.width'/'page.height' — see 'src/utils/scanBoxes.ts'.
     */
    regions: Region[]
    /**
     * The text read from each box, index-aligned with 'regions' — '' for a box that
     * read as nothing, which 'text' drops. Kept per box rather than only joined so
     * the geometry check can tell a label's box from a value's by what it says, not
     * just where it sits: see 'verifyValueGeometry' in 'src/utils/scanBoxes.ts'.
     */
    texts: string[]
    /** The row's recognised text, boxes joined with a space; '' when it read as nothing. */
    text: string
}

/** A page the detector and recogniser saw, plus the geometry of what was read. */
export interface OcrPage {
    rows: OcrRow[]
    /** Pixel size of the buffer the regions are expressed in. */
    width: number
    height: number
}

/**
 * Read a page of RGBA pixels, keeping each line's geometry as well as its text.
 *
 * 'recognize' is the text-only view of this. Both must come from one run: the scan
 * panel draws the boxes *and* the values, and running the engine twice to get each
 * would double the seconds a scan costs and let the two disagree.
 */
export async function recognizePage(
    rgba: Uint8ClampedArray | Uint8Array,
    width: number,
    height: number,
    options: OcrOptions = {},
): Promise<OcrPage> {
    const base = options.base ?? DEFAULT_BASE
    // There is one tier, so an omitted option and the default are the same value.
    // Kept as a lookup rather than a literal so this still reads as "the caller's
    // choice, defaulted" rather than as a hard-coded model.
    const tier: OcrModelTier = options.tier ?? 'small'
    const progress = options.onProgress ?? (() => {})

    progress(0)
    const { det, rec, dict } = await loadModels(base, tier, !options.base)

    // The detector sees the whole page scaled down to a bounded size. Bounded
    // rather than fixed: aspect ratio is preserved, and both sides are rounded to a
    // multiple of 32 because the detector's backbone downsamples by 32.
    const scale = Math.min(1, DET_LIMIT_SIDE / Math.max(width, height))
    const detW = Math.max(32, Math.round((width * scale) / 32) * 32)
    const detH = Math.max(32, Math.round((height * scale) / 32) * 32)
    const page = sampleRect(rgba, width, height, 0, 0, width, height, detW, detH)

    const detOut = await det.run({ [det.inputNames[0]]: detTensor(page, detW, detH) })
    const map = detOut[det.outputNames[0]]
    const mapW = Number(map.dims[map.dims.length - 1])
    const mapH = Number(map.dims[map.dims.length - 2])

    progress(0.35)

    // The map is in detector-input space; rescale X and Y independently into original pixels.
    const regions = detectRegions(map.data as Float32Array, mapW, mapH, mapW / width, mapH / height)
    const rows = rowsFromBoxes(regions)

    const out: OcrRow[] = []
    for (let i = 0; i < rows.length; i++) {
        const parts: string[] = []
        const texts: string[] = []
        for (const box of rows[i]) {
            const text = await readBox(rec, dict, rgba, width, height, box)
            texts.push(text)
            if (text !== '') parts.push(text)
        }
        out.push({ regions: rows[i], texts, text: parts.join(' ') })
        progress(0.35 + (0.65 * (i + 1)) / rows.length)
    }

    progress(1)
    return { rows: out, width, height }
}

/**
 * Read a page of RGBA pixels into lines of text.
 *
 * The return value is line-oriented on purpose: findHormoneValues splits on
 * newlines and reads one line at a time, and those lines have to match the visual
 * lines of the report. A row the recogniser read as nothing is not a line, so it is
 * dropped rather than becoming a blank line between two real ones.
 */
export async function recognize(
    rgba: Uint8ClampedArray | Uint8Array,
    width: number,
    height: number,
    options: OcrOptions = {},
): Promise<string[]> {
    const page = await recognizePage(rgba, width, height, options)
    return page.rows.map((row) => row.text).filter((text) => text !== '')
}

