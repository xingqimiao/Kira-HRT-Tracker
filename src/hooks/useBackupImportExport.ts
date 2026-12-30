import { useState } from 'react';
import { decompressData, encryptData, decryptData } from '../../logic';
import { detectForeignFormat, convertForeignPayload, type ForeignSource } from '../utils/backup/foreignImport';
import { parseBackupImport } from '../utils/backup/parseBackupImport';
import { applyLegacyAnalyteToPayload, countLegacyLabs } from '../utils/backup/labAnalyteImport';
import { toLegacyExport } from '../utils/backup/legacyExport';
import { gelProductsForMerge, readGelProducts, writeGelProductsDurably } from '../utils/gelProducts';
import { decryptFeatherline, mapFeatherlineSnapshot } from '../utils/backup/featherlineBackup';
import { saveTextFile } from '../utils/native/saveFile';
import { normalizeSyncState, type SyncState } from '../utils/backup/syncMerge';
import type { ImportMode } from '../components/ImportSection';
import type { RestorePreview, RestoreOutcome } from './useCoreSync';

export type PendingImport =
    | { kind: 'json'; text: string }
    | { kind: 'featherline'; bytes: Uint8Array };

interface UseBackupImportExportParams {
    mode: 'transfem' | 'transmasc';
    currentView: string;
    eventsCount: number;
    labResultsCount: number;
    t: (key: string) => string;
    showDialog: (type: 'alert' | 'confirm', message: string, onConfirm?: () => void) => void;
    buildExportPayload: () => any;
    countInvalidImport: (payload: unknown, opts?: { legacyAnalyteFromUnit?: boolean; mode?: ImportMode; updateExisting?: boolean }) => number;
    countRepairableImport: (payload: unknown, opts?: { legacyAnalyteFromUnit?: boolean }) => number;
    sanitizeImportForOverwrite: (payload: unknown, opts?: { legacyAnalyteFromUnit?: boolean }) => unknown;
    mergeImportedData: (payload: unknown, opts?: { legacyAnalyteFromUnit?: boolean; mode?: ImportMode; updateExisting?: boolean }) => boolean;
    restoreToCloud: (state: SyncState) => Promise<RestoreOutcome>;
    previewRestore: (state: SyncState, mode: 'transfem' | 'transmasc') => Promise<RestorePreview | null>;
}

/**
 * Orchestrates backup file import, preview, password-protected decryption
 * (Kira/Oyama/Transmtf JSON envelopes + Featherline binary archives), cloud
 * restore preview/overwrite, and JSON export.
 */
export function useBackupImportExport({
    mode,
    currentView,
    eventsCount,
    labResultsCount,
    t,
    showDialog,
    buildExportPayload,
    countInvalidImport,
    countRepairableImport,
    sanitizeImportForOverwrite,
    mergeImportedData,
    restoreToCloud,
    previewRestore,
}: UseBackupImportExportParams) {
    const [isPasswordInputOpen, setIsPasswordInputOpen] = useState(false);
    const [pendingImport, setPendingImport] = useState<PendingImport | null>(null);
    const [importReview, setImportReview] = useState<{ data: string; nonce: number } | null>(null);

    const applyImportedPayload = async (
        parsed: unknown,
        source: ForeignSource | null,
        opts?: { legacyAnalyteFromUnit?: boolean; mode?: ImportMode; updateExisting?: boolean },
    ): Promise<boolean> => {
        const { payload, gelProducts, skipped } = convertForeignPayload(parsed, source ?? 'kira');
        const versioned = payload as { version?: unknown; meta?: { version?: unknown } } | null;
        if (Number(versioned?.version) > 3 || Number(versioned?.meta?.version) > 3) {
            showDialog('alert', t('account.merge_failed'));
            return false;
        }
        const invalid = countInvalidImport(payload, opts);
        if (invalid > 0) {
            showDialog('alert', t('import.invalid_records').replace('{n}', String(invalid)));
            return false;
        }
        const newGelProducts = gelProducts ? gelProductsForMerge(gelProducts) : [];
        if (newGelProducts === null) {
            showDialog('alert', t('import.gel_products_conflict'));
            return false;
        }
        const existingProducts = readGelProducts();
        const notifySkipped = () => {
            const count = (skipped.doses ?? 0) + (skipped.labs ?? 0);
            if (count > 0 && skipped.reasons && skipped.reasons.length > 0) {
                showDialog('alert', t('import.skipped_rows')
                    .replace('{n}', String(count))
                    .replace('{why}', skipped.reasons.join('; ')));
            }
        };
        if (opts?.mode === 'overwrite') {
            const legacyApplied = opts.legacyAnalyteFromUnit ? applyLegacyAnalyteToPayload(payload) : payload;
            const sanitized = sanitizeImportForOverwrite(legacyApplied, opts);
            const mergedGelProducts = newGelProducts.length ? [...existingProducts, ...newGelProducts] : existingProducts;
            const withGel = (sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized) && newGelProducts.length)
                ? {
                    ...(sanitized as Record<string, any>),
                    appState: {
                        ...((sanitized as Record<string, any>).appState ?? {}),
                        settings: {
                            ...(((sanitized as Record<string, any>).appState?.settings) ?? {}),
                            gelProducts: mergedGelProducts,
                        },
                    },
                }
                : sanitized;
            const outcome = await restoreToCloud(normalizeSyncState(withGel));
            if (outcome.ok) {
                if (newGelProducts.length) {
                    await writeGelProductsDurably(mergedGelProducts).catch(() => undefined);
                }
                showDialog('alert', t('import.overwrite_success'));
                notifySkipped();
                return true;
            }
            showDialog('alert', t(
                outcome.reason === 'conflict' ? 'import.overwrite_conflict'
                    : outcome.reason === 'unavailable' ? 'import.overwrite_needs_signin'
                        : 'import.overwrite_failed',
            ));
            return false;
        }
        if (newGelProducts.length) {
            try {
                await writeGelProductsDurably([...existingProducts, ...newGelProducts]);
                if (JSON.stringify(readGelProducts()) !== JSON.stringify([...existingProducts, ...newGelProducts])) {
                    throw new Error('gel catalog changed during import');
                }
            } catch {
                showDialog('alert', t('account.merge_failed'));
                return false;
            }
        }
        const ok = mergeImportedData(payload, opts);
        if (!ok && newGelProducts.length) {
            showDialog('alert', t('import.merge_partial'));
        } else if (ok) {
            notifySkipped();
        }
        return ok;
    };

    const previewImport = async (input: string | ArrayBuffer): Promise<{ source: string; doses: number; labs: number; legacyLabs: number; repairable: number; defaultRepair: boolean } | null> => {
        try {
            const backup = await parseBackupImport(input);
            if (backup.kind !== 'plaintext') return null;
            const source = backup.source ?? 'kira';
            const { payload, normalized } = convertForeignPayload(backup.parsed, source);
            const counted = payload as {
                events?: unknown[];
                labResults?: unknown[];
                modes?: Record<string, { events?: unknown[]; labResults?: unknown[] }>;
            };
            const labs = counted.modes
                ? Object.values(counted.modes).flatMap(b => Array.isArray(b?.labResults) ? b.labResults : [])
                : Array.isArray(counted.labResults) ? counted.labResults : [];
            const legacyLabs = countLegacyLabs(payload);
            const repairable = countRepairableImport(payload, { legacyAnalyteFromUnit: legacyLabs > 0 });
            const explicitOyama = Boolean(
                backup.parsed && typeof backup.parsed === 'object'
                && (backup.parsed as Record<string, unknown>).format === 'oyama-hrt-complete-backup',
            );
            // Only default in-place repair ON for genuine foreign backups (Featherline,
            // Transmtf, explicit Oyama format, or payloads where alias normalization ran)
            // so merging a pre-marker Kira v2/v3 backup never silently reverts newer edits.
            const defaultRepair = repairable > 0 && (
                source === 'featherline'
                || source === 'transmtf'
                || explicitOyama
                || Boolean(normalized)
            );
            return {
                source,
                doses: counted.modes ? Object.values(counted.modes).reduce((n, b) => n + (Array.isArray(b?.events) ? b.events.length : 0), 0) : counted.events?.length ?? 0,
                labs: labs.length,
                legacyLabs,
                repairable,
                defaultRepair,
            };
        } catch {
            return null;
        }
    };

    const restorePreviewFor = async (input: string | ArrayBuffer) => {
        try {
            const backup = await parseBackupImport(input);
            if (backup.kind !== 'plaintext') return null;
            const { payload } = convertForeignPayload(backup.parsed, backup.source ?? 'kira');
            return previewRestore(normalizeSyncState(payload), mode);
        } catch {
            return null;
        }
    };

    const importEventsFromJson = async (
        input: string | ArrayBuffer,
        opts?: { legacyAnalyteFromUnit?: boolean; mode?: ImportMode; updateExisting?: boolean },
    ): Promise<boolean> => {
        try {
            const backup = await parseBackupImport(input);
            if (backup.kind === 'unreadable') {
                showDialog('alert', t('drawer.import_error'));
                return false;
            }
            if (backup.kind === 'featherline') {
                setPendingImport({ kind: 'featherline', bytes: backup.bytes });
                setIsPasswordInputOpen(true);
                return true;
            }
            if (backup.kind === 'encrypted') {
                setPendingImport({ kind: 'json', text: backup.text });
                setIsPasswordInputOpen(true);
                return true;
            }
            return applyImportedPayload(backup.parsed, backup.source, opts);
        } catch (err) {
            console.error(err);
            showDialog('alert', t('drawer.import_error'));
            return false;
        }
    };

    const handlePasswordSubmit = async (password: string) => {
        if (!pendingImport) return;
        try {
            if (pendingImport.kind === 'featherline') {
                if (!pendingImport.bytes) return;
                const json = await decryptFeatherline(pendingImport.bytes, password);
                const mapped = mapFeatherlineSnapshot(json);
                if (currentView === 'settings-import') {
                    setIsPasswordInputOpen(false);
                    setPendingImport(null);
                    // Pass the raw decrypted Featherline snapshot so previewImport
                    // detects `source: 'featherline'`, defaults in-place repair on,
                    // and reports skipped rows only after the user confirms.
                    setImportReview({ data: json, nonce: Date.now() });
                    return;
                }
                const ok = mergeImportedData(mapped);
                if (ok) {
                    setIsPasswordInputOpen(false);
                    setPendingImport(null);
                    const reasons = mapped.skipped.reasons;
                    if (reasons.length > 0) {
                        showDialog('alert', t('import.skipped_rows')
                            .replace('{n}', String(mapped.skipped.doses + mapped.skipped.labs))
                            .replace('{why}', reasons.join('; ')));
                    }
                } else {
                    showDialog('alert', t('import.decrypt_error'));
                }
                return;
            }

            if (!pendingImport.text) return;
            const decrypted = await decryptData(pendingImport.text, password);
            if (!decrypted) {
                showDialog('alert', t('import.decrypt_error'));
                return;
            }
            let parsed = JSON.parse(decrypted);
            if (parsed && typeof parsed === 'object' && typeof parsed.c === 'string') {
                parsed = JSON.parse(await decompressData(parsed.c));
            }
            const source = detectForeignFormat(JSON.stringify(parsed)).source;
            const legacyLabs = countLegacyLabs(convertForeignPayload(parsed, source ?? 'kira').payload);
            if (currentView === 'settings-import') {
                setIsPasswordInputOpen(false);
                setPendingImport(null);
                setImportReview({ data: JSON.stringify(parsed), nonce: Date.now() });
                return;
            }
            const opts = legacyLabs > 0 ? { legacyAnalyteFromUnit: true } : undefined;
            if (await applyImportedPayload(parsed, source, opts)) {
                setIsPasswordInputOpen(false);
                setPendingImport(null);
            }
        } catch (e) {
            console.error(e);
            showDialog('alert', t('import.decrypt_error'));
        }
    };

    const handleQuickExport = (legacy = false) => {
        if (eventsCount === 0 && labResultsCount === 0) {
            showDialog('alert', t('drawer.empty_export'));
            return;
        }
        const payload = buildExportPayload();
        const json = JSON.stringify(legacy ? toLegacyExport(payload) : payload, null, 2);
        navigator.clipboard.writeText(json).then(() => {
            showDialog('alert', t('drawer.export_copied'));
        }).catch(err => {
            console.error('Failed to copy: ', err);
        });
    };

    const handleExportConfirm = async (encrypt: boolean, customPassword?: string, legacy = false): Promise<string | null> => {
        const payload = buildExportPayload();
        const json = JSON.stringify(legacy ? toLegacyExport(payload) : payload, null, 2);
        const dateStamp = new Date().toISOString().split('T')[0];

        if (encrypt) {
            const { data, password } = await encryptData(json, customPassword);
            saveTextFile(`hrt-dosages-encrypted-${dateStamp}.json`, 'application/json', data);
            if (!customPassword) {
                return password;
            }
        } else {
            saveTextFile(`hrt-dosages-${dateStamp}.json`, 'application/json', json);
        }
        return null;
    };

    return {
        isPasswordInputOpen,
        setIsPasswordInputOpen,
        importReview,
        setImportReview,
        previewImport,
        restorePreviewFor,
        importEventsFromJson,
        handlePasswordSubmit,
        handleQuickExport,
        handleExportConfirm,
    };
}
