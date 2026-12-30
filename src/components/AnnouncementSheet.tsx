import React, { useEffect, useState } from 'react';
import Icon from './Icon';
import { AlertTriangle, ExternalLink, Info, ShieldCheck } from '../icons';
import { AdaptiveSheet } from '../ui/proto';
import { useTranslation } from '../contexts/LanguageContext';
import { useUpdateSheet } from '../utils/updateSheet';
import { openExternalUrl } from '../utils/native/externalLinks';
import {
    dismissAnnouncement,
    fetchPendingAnnouncement,
    safeAnnouncementUrl,
    type AnnouncementItem,
} from '../utils/announcements';

/**
 * Broadcast announcement bottom sheet (MD3E AdaptiveSheet).
 *
 * Compatible with Android's `UpdateSheet`: if an update sheet is currently open,
 * this sheet waits quietly until the update sheet closes so two sheets never stack.
 */
const AnnouncementSheet: React.FC = () => {
    const { t, lang } = useTranslation();
    const updateSheet = useUpdateSheet();
    const [announcement, setAnnouncement] = useState<AnnouncementItem | null>(null);

    useEffect(() => {
        let cancelled = false;
        const timer = window.setTimeout(() => {
            void fetchPendingAnnouncement(lang).then((item) => {
                if (!cancelled && item) setAnnouncement(item);
            });
        }, 1200);
        return () => {
            cancelled = true;
            window.clearTimeout(timer);
        };
    }, [lang]);

    const handleDismiss = () => {
        if (announcement) dismissAnnouncement(announcement.id);
        setAnnouncement(null);
    };

    const actionUrl = safeAnnouncementUrl(announcement?.action_url);
    const handleAction = () => {
        if (actionUrl) {
            void openExternalUrl(actionUrl);
        }
    };

    const open = Boolean(announcement) && !updateSheet;
    const badgeIcon = announcement?.kind === 'privacy'
        ? ShieldCheck
        : announcement?.kind === 'maintenance'
            ? AlertTriangle
            : Info;

    return (
        <AdaptiveSheet
            open={open}
            onClose={announcement?.dismissible === false ? () => {} : handleDismiss}
            title={announcement?.title ?? ''}
            closeLabel={t('btn.close')}
        >
            {announcement && (
                <div className="d-col" style={{ gap: 16 }}>
                    <div
                        style={{
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: 12,
                            padding: '14px 16px',
                            borderRadius: 22,
                            background: announcement.kind === 'maintenance' ? 'var(--warnc)' : 'var(--sch)',
                            color: announcement.kind === 'maintenance' ? 'var(--onterc)' : 'var(--on)',
                        }}
                    >
                        <span
                            style={{
                                width: 38,
                                height: 38,
                                borderRadius: 19,
                                display: 'grid',
                                placeItems: 'center',
                                flexShrink: 0,
                                background: announcement.kind === 'maintenance' ? 'var(--warn)' : 'var(--pric)',
                                color: announcement.kind === 'maintenance' ? 'var(--onwarn, #fff)' : 'var(--onpric)',
                            }}
                        >
                            <Icon icon={badgeIcon} size={20} />
                        </span>
                        <div
                            style={{
                                fontSize: 13.5,
                                lineHeight: 1.65,
                                whiteSpace: 'pre-line',
                                color: 'inherit',
                            }}
                        >
                            {announcement.body}
                        </div>
                    </div>

                    <div style={{ display: 'flex', gap: 10 }}>
                        {actionUrl && announcement.action_label && (
                            <button
                                type="button"
                                className="btn t"
                                data-m
                                style={{ flex: 1, height: 48 }}
                                onClick={handleAction}
                            >
                                <Icon icon={ExternalLink} size={16} />
                                {announcement.action_label}
                            </button>
                        )}
                        {announcement.dismissible !== false && (
                            <button
                                type="button"
                                className="btn"
                                data-m
                                style={{ flex: 1, height: 48 }}
                                onClick={handleDismiss}
                            >
                                {t('btn.ok')}
                            </button>
                        )}
                    </div>
                </div>
            )}
        </AdaptiveSheet>
    );
};

export default AnnouncementSheet;
