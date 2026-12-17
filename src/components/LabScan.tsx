import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Icon from './Icon';
import {
    AlertCircle,
    AlertTriangle,
    Camera,
    Check,
    Cpu,
    Download,
    HardDrive,
    ImagePlus,
} from '../icons';
import { M3LoadingIndicator } from '@alerix/m3-loading-indicator/react';
import { useTranslation } from '../contexts/LanguageContext';
import { createImage } from '../utils/ocr/cropImage';
import { findHormoneValues, normalizeText, type HormoneCandidate } from '../utils/ocr/ocrParse';
import { detectDocumentOrientation, normalizeAndRotateImage } from '../utils/ocr/docOrientation';
import { fitContent, regionToBox, verifyValueGeometry, type PairVerdict } from '../utils/ocr/scanBoxes';
import type { OcrPage } from '../utils/ocr/ppocr';
import {
    cancelOcrModelDownload,
    formatBytesMb,
    getOcrModelStatus,
    startOcrModelDownload,
    type OcrDownloadEvent,
    type OcrModelStatus,
} from '../utils/ocr/ocrModels';

interface LabScanProps {
    /** Prefill the form with what was read. The user still edits and saves it. */
    onExtracted: (candidates: HormoneCandidate[]) => void;
    /** Direct save without jumping to the manual entry form. */
    onDirectSave?: (candidates: HormoneCandidate[]) => void;
    onCancel: () => void;
}

type ScanState =
    | { kind: 'idle' }
    | { kind: 'preparing' }
    | { kind: 'recognising'; progress: number }
    | { kind: 'done'; candidates: HormoneCandidate[]; page: OcrPage }
    | { kind: 'failed'; message: string };

const MIN_RECOMMENDED_RAM_MB = 1024;
const MAX_UPSCALE = 3;
const MAX_EDGE = 2400;

async function toPixels(dataUrl: string): Promise<{
    pixels: Uint8ClampedArray;
    width: number;
    height: number;
}> {
    const image = await createImage(dataUrl);
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('canvas 2d context unavailable');
    ctx.drawImage(image, 0, 0);
    const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return { pixels: frame.data, width: canvas.width, height: canvas.height };
}

/**
 * Scan a lab report locally with PP-LCNet orientation + PP-OCRv6 (ONNX Runtime Web):
 * - Android native: downloads verified models once into filesDir/ocr-models/
 * - Web: loads same-origin /ocr/ assets
 *
 * Preserves full-resolution upscaling/normalization, detected bounding boxes, and
 * geometric label/value pair checking (`verifyValueGeometry`). Nothing is saved
 * without explicit user confirmation.
 */
const LabScan: React.FC<LabScanProps> = ({ onExtracted, onDirectSave, onCancel }) => {
    const { t } = useTranslation();
    const cameraInputRef = useRef<HTMLInputElement>(null);
    const galleryInputRef = useRef<HTMLInputElement>(null);

    const [modelStatus, setModelStatus] = useState<OcrModelStatus>(() => getOcrModelStatus());
    const [downloadEvent, setDownloadEvent] = useState<OcrDownloadEvent | null>(null);
    const [downloadError, setDownloadError] = useState<string | null>(null);
    const [state, setState] = useState<ScanState>({ kind: 'idle' });
    const [preview, setPreview] = useState<string | null>(null);
    const [active, setActive] = useState<number | null>(null);

    const imageRef = useRef<HTMLImageElement>(null);
    const [imageBox, setImageBox] = useState<{ width: number; height: number } | null>(null);

    const refreshStatus = useCallback(() => {
        setModelStatus(getOcrModelStatus());
    }, []);

    useEffect(() => {
        const onProgress = (event: Event) => {
            const detail = (event as CustomEvent<OcrDownloadEvent>).detail;
            if (!detail) return;
            if (detail.phase === 'done') {
                setDownloadEvent(null);
                setDownloadError(null);
                refreshStatus();
                return;
            }
            if (detail.phase === 'cancelled') {
                setDownloadEvent(null);
                refreshStatus();
                return;
            }
            if (detail.phase === 'error') {
                setDownloadEvent(null);
                setDownloadError(detail.error || t('scan.download_failed'));
                refreshStatus();
                return;
            }
            setDownloadError(null);
            setDownloadEvent(detail);
        };

        window.addEventListener('hrt-ocr-download', onProgress);
        return () => window.removeEventListener('hrt-ocr-download', onProgress);
    }, [refreshStatus, t]);

    useLayoutEffect(() => {
        const element = imageRef.current;
        if (!element) return;
        const measure = () => setImageBox({ width: element.clientWidth, height: element.clientHeight });
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        return () => observer.disconnect();
    }, [preview]);

    const candidateRow = useMemo<number[]>(() => {
        if (state.kind !== 'done') return [];
        const first = new Map<string, number>();
        state.candidates.forEach((candidate, index) => {
            if (!first.has(candidate.source)) first.set(candidate.source, index);
        });
        return state.page.rows.map((row) => {
            const key = normalizeText(row.text).trim().slice(0, 120);
            return first.has(key) ? (first.get(key) as number) : -1;
        });
    }, [state]);

    const pairVerdicts = useMemo<PairVerdict[]>(() => {
        if (state.kind !== 'done') return [];
        const rows = state.page.rows.map((row) => row.regions.map((region, i) => ({
            region,
            text: row.texts[i] ?? '',
        })));
        const rowOf = new Array<number>(state.candidates.length).fill(-1);
        candidateRow.forEach((candidate, rowIndex) => {
            if (candidate >= 0 && rowOf[candidate] < 0) rowOf[candidate] = rowIndex;
        });
        return state.candidates.map((candidate, i) => rowOf[i] < 0
            ? { status: 'unevaluated', issues: [] }
            : verifyValueGeometry(rows, rowOf[i], candidate.value));
    }, [state, candidateRow]);

    const hasDoubt = pairVerdicts.some((verdict) => verdict.status === 'doubt');

    const analyteLabel = (analyte: HormoneCandidate['analyte']): string => {
        switch (analyte) {
            case 'E2': return t('scan.analyte_e2');
            case 'T': return t('scan.analyte_t');
            case 'PRL': return t('scan.analyte_prl');
            case 'LH': return t('scan.analyte_lh');
            case 'FSH': return t('scan.analyte_fsh');
        }
    };

    const downloadItemLabel = (ev: OcrDownloadEvent): string => {
        const step = ev.fileIndex !== undefined && ev.fileCount
            ? `${ev.fileIndex + 1}/${ev.fileCount} `
            : '';
        if (ev.phase === 'verifying') {
            return `${step}${t('scan.download_verifying')}`;
        }
        switch (ev.fileKey) {
            case 'ori': return `${step}${t('scan.download_item_ori')}`;
            case 'det': return `${step}${t('scan.download_item_mmproj')}`;
            case 'rec':
            case 'dict': return `${step}${t('scan.download_item_llm')}`;
            default: return ev.fileName || t('scan.download_preparing');
        }
    };

    const handleStartDownload = () => {
        setDownloadError(null);
        const started = startOcrModelDownload();
        if (!started) {
            setDownloadError(t('scan.native_only_desc'));
            return;
        }
        setDownloadEvent({
            phase: 'downloading',
            fileIndex: 0,
            fileCount: 4,
            fileKey: 'ori',
            overallDownloaded: modelStatus.installedBytes,
            overallTotal: modelStatus.requiredBytes,
        });
        refreshStatus();
    };

    const handleCancelDownload = () => {
        cancelOcrModelDownload();
        setDownloadEvent(null);
        refreshStatus();
    };

    const runRecognition = useCallback(async (dataUrl: string) => {
        setState({ kind: 'preparing' });
        let upright = dataUrl;
        try {
            const cwDegrees = await detectDocumentOrientation(dataUrl);
            upright = await normalizeAndRotateImage(dataUrl, cwDegrees, MAX_EDGE, MAX_UPSCALE);
            setPreview(upright);
        } catch {
            try {
                upright = await normalizeAndRotateImage(dataUrl, 0, MAX_EDGE, MAX_UPSCALE);
                setPreview(upright);
            } catch {
                upright = dataUrl;
            }
        }

        try {
            setState({ kind: 'recognising', progress: 0 });
            const { detectSkewDegrees, recognizePage } = await import('../utils/ocr/ppocr');
            let { pixels, width, height } = await toPixels(upright);
            try {
                const skew1 = await detectSkewDegrees(pixels, width, height);
                if (Math.abs(skew1) >= 1.5 && Math.abs(skew1) <= 45) {
                    let deskewed = await normalizeAndRotateImage(upright, -skew1, MAX_EDGE, 1);
                    let nextPixels = await toPixels(deskewed);
                    const skew2 = await detectSkewDegrees(nextPixels.pixels, nextPixels.width, nextPixels.height);
                    if (Math.abs(skew2) >= 0.4 && Math.abs(skew1 + skew2) <= 45) {
                        deskewed = await normalizeAndRotateImage(upright, -(skew1 + skew2), MAX_EDGE, 1);
                        nextPixels = await toPixels(deskewed);
                    }
                    upright = deskewed;
                    setPreview(upright);
                    ({ pixels, width, height } = nextPixels);
                }
            } catch {
                // Fine deskew is best-effort; continue with the coarse-oriented image.
            }
            const page = await recognizePage(pixels, width, height, {
                onProgress: (fraction) => setState({ kind: 'recognising', progress: fraction }),
            });
            const lines = page.rows.map((row) => row.text).filter((text) => text !== '');
            const candidates = findHormoneValues(lines.join('\n'));
            setState({ kind: 'done', candidates, page });
        } catch (error: unknown) {
            const rawMsg = error instanceof Error ? error.message : String(error || '');
            setState({ kind: 'failed', message: rawMsg || t('scan.error_generic') });
        }
    }, [t]);

    const handleFile = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;
        if (file.size > 20 * 1024 * 1024) {
            setState({ kind: 'failed', message: t('scan.error_too_large') });
            return;
        }
        const reader = new FileReader();
        reader.addEventListener('load', () => {
            const dataUrl = reader.result?.toString() ?? null;
            setPreview(dataUrl);
            setActive(null);
            if (dataUrl) void runRecognition(dataUrl);
        });
        reader.readAsDataURL(file);
    };

    const reset = () => {
        setPreview(null);
        setImageBox(null);
        setActive(null);
        setState({ kind: 'idle' });
        if (cameraInputRef.current) cameraInputRef.current.value = '';
        if (galleryInputRef.current) galleryInputRef.current.value = '';
    };

    const muted = 'text-[var(--color-m3-on-surface-variant)] ';
    const on = 'text-[var(--color-m3-on-surface)] ';

    // Active download progress screen (Android native)
    const isDownloading = Boolean(downloadEvent) || modelStatus.downloading;
    if (modelStatus.supported && !modelStatus.installed && isDownloading) {
        const total = downloadEvent?.overallTotal || modelStatus.requiredBytes;
        const done = downloadEvent?.overallDownloaded ?? modelStatus.installedBytes;
        const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
        const fileTotal = downloadEvent?.fileTotal || 0;
        const fileDone = downloadEvent?.fileDownloaded || 0;

        return (
            <div className="d-col" style={{ gap: 16 }}>
                <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <M3LoadingIndicator size={18} color="var(--pri)" />
                        <b style={{ fontSize: 15 }}>{t('scan.downloading_title')}</b>
                    </div>
                    <div style={{ fontSize: 13, color: 'var(--var)', lineHeight: 1.5 }}>
                        {downloadEvent ? downloadItemLabel(downloadEvent) : t('scan.download_preparing')}
                    </div>
                    <div className="h-2 rounded-full bg-[var(--color-m3-surface-container-high)] overflow-hidden">
                        <div
                            className="h-full bg-[var(--color-m3-primary)] transition-[width] duration-200"
                            style={{ width: `${pct}%` }}
                        />
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: 'var(--var)' }} className="tabular-nums">
                        <span>
                            {formatBytesMb(done)} / {formatBytesMb(total)}
                            {fileTotal > 0 ? ` (${formatBytesMb(fileDone)} / ${formatBytesMb(fileTotal)})` : ''}
                        </span>
                        <span>{pct}%</span>
                    </div>
                </div>
                <button type="button" onClick={handleCancelDownload} className="btn x">
                    {t('btn.cancel')}
                </button>
            </div>
        );
    }

    // First-time consent & storage/performance requirements screen (Android native)
    if (modelStatus.supported && !modelStatus.installed) {
        const storageLow = modelStatus.freeStorageBytes > 0
            && modelStatus.freeStorageBytes < modelStatus.requiredBytes + 100 * 1024 * 1024;
        const ramLow = modelStatus.totalRamMb > 0 && modelStatus.totalRamMb < MIN_RECOMMENDED_RAM_MB;

        return (
            <div className="d-col" style={{ gap: 16 }}>
                <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <span className="ic p" style={{ width: 38, height: 38, borderRadius: '50%', background: 'var(--pric)', color: 'var(--onpric)', display: 'grid', placeItems: 'center', flex: 'none' }}>
                            <Icon icon={Download} size={18} />
                        </span>
                        <b style={{ fontSize: 15 }}>{t('scan.consent_title')}</b>
                    </div>

                    <div className="d-col" style={{ gap: 8, paddingTop: 4 }}>
                        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12.5, lineHeight: 1.5, color: storageLow ? 'var(--color-m3-error)' : 'var(--var)' }}>
                            <Icon icon={HardDrive} size={15} className="shrink-0 mt-0.5" />
                            <span>
                                {t('scan.req_storage')
                                    .replace('{required}', formatBytesMb(modelStatus.requiredBytes))
                                    .replace('{free}', modelStatus.freeStorageBytes > 0 ? formatBytesMb(modelStatus.freeStorageBytes) : '—')}
                            </span>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12.5, lineHeight: 1.5, color: ramLow ? 'var(--color-m3-error)' : 'var(--var)' }}>
                            <Icon icon={Cpu} size={15} className="shrink-0 mt-0.5" />
                            <span>
                                {t('scan.req_perf')
                                    .replace('{ram}', modelStatus.totalRamMb > 0 ? `${(modelStatus.totalRamMb / 1024).toFixed(1)} GB` : '—')}
                            </span>
                        </div>
                    </div>
                </div>

                {downloadError && (
                    <div className="flex items-start gap-2 p-2.5 text-xs text-cos-error callout border-cos-error">
                        <Icon icon={AlertCircle} size={14} className="shrink-0 mt-0.5" />
                        <span>{downloadError}</span>
                    </div>
                )}

                <div style={{ display: 'flex', gap: 8 }}>
                    <button type="button" onClick={onCancel} className="btn x" style={{ flex: 1 }}>
                        {t('scan.consent_decline')}
                    </button>
                    <button
                        type="button"
                        onClick={handleStartDownload}
                        disabled={storageLow}
                        className="btn"
                        style={{ flex: 1.4, opacity: storageLow ? 0.5 : 1 }}
                    >
                        <Icon icon={Download} size={16} />
                        <span>{t('scan.consent_agree')}</span>
                    </button>
                </div>
            </div>
        );
    }

    const fit = state.kind === 'done' && imageBox
        ? fitContent(state.page.width, state.page.height, imageBox.width, imageBox.height)
        : null;

    const boxes = state.kind === 'done' && fit
        ? state.page.rows.flatMap((row, rowIndex) => row.regions.map((region, boxIndex) => {
            const candidate = candidateRow[rowIndex];
            return {
                key: `${rowIndex}-${boxIndex}`,
                candidate,
                boxIndex,
                box: regionToBox(region, fit),
                value: state.candidates[candidate],
                doubt: candidate >= 0 && pairVerdicts[candidate]?.status === 'doubt',
            };
        }))
        : [];

    const busy = state.kind === 'preparing' || state.kind === 'recognising';

    return (
        <div className="d-col" style={{ gap: 16 }}>
            {state.kind === 'failed' && (
                <div className="flex items-start gap-2 p-2.5 text-xs text-cos-error callout border-cos-error">
                    <Icon icon={AlertCircle} size={14} className="shrink-0 mt-0.5" />
                    <span>{state.message}</span>
                </div>
            )}

            {preview && (
                <div className="relative rounded-lg overflow-hidden border border-[var(--color-m3-outline-variant)] bg-[var(--color-m3-surface-container-lowest)]">
                    <img ref={imageRef} src={preview} alt="" className="block w-full max-h-64 object-contain" />
                    {boxes.length > 0 && (
                        <div className="absolute inset-0 pointer-events-none">
                            {boxes.map(({ key, candidate, boxIndex, box, value, doubt }) => candidate < 0 ? (
                                <div
                                    key={key}
                                    className="absolute rounded-[2px] border border-dashed opacity-30"
                                    style={{ ...box, borderColor: 'var(--color-m3-outline)' }}
                                />
                            ) : (
                                <button
                                    key={key}
                                    type="button"
                                    className={`absolute rounded-[2px] border-2 pointer-events-auto transition-colors ${doubt ? 'border-dotted' : 'border-solid'}`}
                                    onMouseEnter={() => setActive(candidate)}
                                    onMouseLeave={() => setActive((previous) => (previous === candidate ? null : previous))}
                                    onFocus={() => setActive(candidate)}
                                    onBlur={() => setActive((previous) => (previous === candidate ? null : previous))}
                                    onClick={() => setActive(active === candidate ? null : candidate)}
                                    style={{
                                        ...box,
                                        borderColor: doubt ? 'var(--color-m3-error)' : 'var(--color-m3-primary)',
                                        backgroundColor: active === candidate
                                            ? (doubt ? 'rgba(255, 180, 171, 0.22)' : 'rgba(255, 177, 200, 0.22)')
                                            : 'rgba(255, 177, 200, 0.03)',
                                        boxShadow: active === candidate
                                            ? `0 0 0 2px ${doubt ? 'var(--color-m3-error)' : 'var(--color-m3-primary)'}`
                                            : 'none',
                                    }}
                                    aria-label={`${analyteLabel(value.analyte)} ${value.value} ${value.unit}${doubt ? ' — ' + t('scan.check_pair') : ''}`}
                                    title={`${value.value} ${value.unit}`}
                                >
                                    {boxIndex === 0 && (
                                        <span
                                            aria-hidden="true"
                                            className="absolute right-full mr-0.5 top-1/2 -translate-y-1/2 flex h-3 min-w-3 items-center justify-center rounded px-0.5 text-[8px] font-bold leading-none tabular-nums shadow-sm pointer-events-none"
                                            style={{
                                                backgroundColor: doubt ? 'var(--color-m3-error)' : 'var(--color-m3-primary)',
                                                color: doubt ? 'var(--color-m3-on-error)' : 'var(--color-m3-on-primary)',
                                                zIndex: 3,
                                            }}
                                        >
                                            {candidate + 1}
                                        </span>
                                    )}
                                    {doubt && boxIndex === 0 && (
                                        <span
                                            aria-hidden="true"
                                            className="absolute right-full mr-4 top-1/2 -translate-y-1/2 flex h-3 w-3 items-center justify-center rounded-full pointer-events-none"
                                            style={{
                                                backgroundColor: 'var(--color-m3-error)',
                                                color: 'var(--color-m3-on-error)',
                                                zIndex: 3,
                                            }}
                                        >
                                            <Icon icon={AlertTriangle} size={8} />
                                        </span>
                                    )}
                                </button>
                            ))}
                        </div>
                    )}
                </div>
            )}

            {state.kind === 'preparing' && (
                <p className={`flex items-center gap-2 text-sm ${muted}`}>
                    <M3LoadingIndicator size={14} color="currentColor" />
                    {t('scan.preparing')}
                </p>
            )}

            {state.kind === 'recognising' && (
                <div className="space-y-2">
                    <p className={`flex items-center gap-2 text-sm ${muted}`}>
                        <M3LoadingIndicator size={14} color="currentColor" />
                        {t('scan.recognising')}
                    </p>
                    <div className="h-1 rounded-full bg-[var(--color-m3-surface-container-high)] overflow-hidden">
                        <div
                            className="h-full bg-[var(--color-m3-primary)] transition-[width] duration-300"
                            style={{ width: `${Math.round(state.progress * 100)}%` }}
                        />
                    </div>
                </div>
            )}

            {state.kind === 'done' && (
                <div className="space-y-3">
                    {state.candidates.length === 0 ? (
                        <div className="space-y-2">
                            <p className={`text-sm ${muted}`}>{t('scan.nothing_found')}</p>
                            {state.page.rows.length > 0 && (
                                <details className={`text-xs ${muted}`}>
                                    <summary className="cursor-pointer">{t('scan.show_source')}</summary>
                                    <ul className="mt-2 space-y-1">
                                        {state.page.rows.map((r, i) => r.text ? (
                                            <li key={i} className="font-mono break-all">{r.text}</li>
                                        ) : null)}
                                    </ul>
                                </details>
                            )}
                        </div>
                    ) : (
                        <>
                            <p className={`text-sm font-medium flex items-center gap-1.5 ${hasDoubt ? 'text-[var(--color-m3-error)]' : 'text-cos-success'}`}>
                                <Icon icon={hasDoubt ? AlertTriangle : Check} size={14} />
                                {t('scan.found').replace('{n}', String(state.candidates.length))}
                            </p>
                            <ul className="space-y-1">
                                {state.candidates.map((c, i) => (
                                    <li key={i} className="border-b border-[var(--color-m3-outline-variant)] last:border-b-0">
                                        <button
                                            type="button"
                                            onClick={() => setActive(active === i ? null : i)}
                                            onMouseEnter={() => setActive(i)}
                                            onMouseLeave={() => setActive((previous) => (previous === i ? null : previous))}
                                            onFocus={() => setActive(i)}
                                            onBlur={() => setActive((previous) => (previous === i ? null : previous))}
                                            aria-pressed={active === i}
                                            style={{ borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}
                                            className={`flex w-full items-baseline justify-between gap-2 px-1 py-2 text-left text-sm ${active === i ? 'bg-[var(--color-m3-surface-container)]' : ''}`}
                                        >
                                            <span className="flex items-baseline gap-2">
                                                <span
                                                    aria-hidden="true"
                                                    className="flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold leading-none tabular-nums"
                                                    style={{ backgroundColor: 'var(--color-m3-primary)', color: 'var(--color-m3-on-primary)' }}
                                                >
                                                    {i + 1}
                                                </span>
                                                <span className={on}>
                                                    {analyteLabel(c.analyte)}
                                                </span>
                                            </span>
                                            <span className={`tabular-nums ${on}`}>
                                                {c.value} <span className={muted}>{c.unit}</span>
                                            </span>
                                        </button>
                                        {pairVerdicts[i]?.status === 'doubt' && (
                                            <p className="flex items-center gap-1 px-1 pb-2 text-xs text-[var(--color-m3-error)]">
                                                <Icon icon={AlertTriangle} size={12} className="shrink-0" />
                                                {t('scan.check_pair')}
                                            </p>
                                        )}
                                    </li>
                                ))}
                            </ul>
                            <details className={`text-xs ${muted}`}>
                                <summary className="cursor-pointer">{t('scan.show_source')}</summary>
                                <ul className="mt-2 space-y-1">
                                    {state.candidates.map((c, i) => (
                                        <li key={i} className="font-mono break-all">{c.source}</li>
                                    ))}
                                </ul>
                            </details>
                        </>
                    )}
                </div>
            )}

            {state.kind === 'done' && state.candidates.length > 0 && (
                <p className={`text-xs ${muted}`}>{t('scan.confirm_title')}</p>
            )}

            {state.kind === 'done' && state.candidates.length > 0 ? (
                <div style={{ display: 'flex', gap: 8 }}>
                    <button type="button" onClick={reset} className="btn x" style={{ flex: 1 }}>
                        {t('scan.retake')}
                    </button>
                    <button
                        type="button"
                        onClick={() => onExtracted(state.candidates)}
                        className="btn t"
                        style={{ flex: 1 }}
                    >
                        {t('scan.use_values')}
                    </button>
                    <button
                        type="button"
                        onClick={() => (onDirectSave ? onDirectSave(state.candidates) : onExtracted(state.candidates))}
                        className="btn"
                        style={{ flex: 1.4 }}
                    >
                        <Icon icon={Check} size={16} />
                        <span>{t('scan.direct_save')}</span>
                    </button>
                </div>
            ) : (
                <div style={{ display: 'flex', gap: 8 }}>
                    <button
                        type="button"
                        onClick={() => cameraInputRef.current?.click()}
                        className="btn t"
                        disabled={busy}
                        style={{ flex: 1, opacity: busy ? 0.5 : 1 }}
                    >
                        <Icon icon={Camera} size={16} />
                        <span>{t('scan.take_photo')}</span>
                    </button>
                    <button
                        type="button"
                        onClick={() => galleryInputRef.current?.click()}
                        className="btn"
                        disabled={busy}
                        style={{ flex: 1, opacity: busy ? 0.5 : 1 }}
                    >
                        <Icon icon={ImagePlus} size={16} />
                        <span>{t('scan.choose')}</span>
                    </button>
                </div>
            )}

            <input
                type="file"
                ref={cameraInputRef}
                onChange={handleFile}
                accept="image/*"
                capture="environment"
                style={{ display: 'none' }}
            />
            <input
                type="file"
                ref={galleryInputRef}
                onChange={handleFile}
                accept="image/jpeg,image/png,image/webp"
                style={{ display: 'none' }}
            />
        </div>
    );
};

export default LabScan;
