import React from 'react';
import { useTranslation } from '../contexts/LanguageContext';
import { openExternalUrl } from '../utils/native/externalLinks';
import ImportSection from '../components/ImportSection';
import { HeaderBack } from '../ui/proto';

interface ImportSettingsProps {
    /** Accepts bytes too — see `ImportSection` for why (Featherline is binary). */
    onImportJson: (
        data: string | ArrayBuffer,
        opts?: { legacyAnalyteFromUnit?: boolean; mode?: import('../components/ImportSection').ImportMode; updateExisting?: boolean },
    ) => boolean | Promise<boolean>;
    /** Whether the signed-in session allows replacing the cloud, not just merging. */
    canOverwrite?: boolean;
    /** Why the replace action is unavailable, when it is. */
    restoreDisabledReason?: 'signed-out' | 'server-off';
    /** Reads the account and describes what replacing it would delete. */
    onRestorePreview?: (data: string | ArrayBuffer) => Promise<import('../hooks/useCoreSync').RestorePreview | null>;
    /** Counts the payload before it is merged — see `ImportSection`. */
    onPreview?: (data: string | ArrayBuffer) => Promise<import('../components/ImportSection').ImportPreview | null>;
    /** Plaintext that only became readable after a password step. */
    review?: { data: string; nonce: number } | null;
    onReviewConsumed?: () => void;
    onBack: () => void;
}

const ImportSettings: React.FC<ImportSettingsProps> = ({
    onImportJson,
    canOverwrite = false,
    restoreDisabledReason,
    onRestorePreview,
    onPreview,
    review,
    onReviewConsumed,
    onBack,
}) => {
    const { t } = useTranslation();

    return (
        <div className="pg on" style={{ maxWidth: 720, marginInline: 'auto', width: '100%' }}>
            <HeaderBack title={t('import.title')} onBack={onBack} backLabel={t('core.back')} />
            <ImportSection
                onImportJson={onImportJson}
                canOverwrite={canOverwrite}
                restoreDisabledReason={restoreDisabledReason}
                onRestorePreview={onRestorePreview}
                onPreview={onPreview}
                review={review}
                onReviewConsumed={onReviewConsumed}
            />

            {/* The Chinese guide carries the field tables, worked example code and a
                prompt to hand an assistant; the English spec stays the authority. */}
            <div style={{ display: 'flex', justifyContent: 'center', marginTop: 24 }}>
                <button
                    type="button"
                    onClick={() => void openExternalUrl('https://github.com/xingqimiao/Kira-HRT-Tracker/blob/HEAD/docs/hrt-import-export-protocol.zh-CN.md')}
                    style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        padding: '7px 14px',
                        borderRadius: 999,
                        border: 0,
                        background: 'var(--sch)',
                        color: 'var(--var)',
                        font: 'inherit',
                        fontSize: 12,
                        fontWeight: 500,
                        cursor: 'pointer',
                    }}
                >
                    <svg className="i" aria-hidden="true" style={{ width: 14, height: 14 }}>
                        <use href="#code" />
                    </svg>
                    {t('import.format_link')}
                    <span aria-hidden="true" style={{ opacity: .7 }}>↗</span>
                </button>
            </div>
        </div>
    );
};

export default ImportSettings;
