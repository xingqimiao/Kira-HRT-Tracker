import { RecordService } from './records.ts';
import { MODES, specForPrefix, type Mode } from './recordKeys.ts';
import { settings, settingsScalars, appStateForRead } from './settings.ts';
import type { AuthContext } from './types.ts';

// ---------------------------------------------------------------------------
// Reassembly — the account's records in the app's own export shape
// ---------------------------------------------------------------------------

/**
 * Rebuild the app's own payload from the account's records.
 *
 * This is what the browser merges against and what the web export returns, so it
 * has to be the shape the app already knows how to read: `version`, the two mode
 * blocks with their collections and tombstone maps, and the scalars that travel
 * beside them.
 *
 * A record whose id this version cannot parse is dropped rather than guessed at —
 * it belongs to a newer client, and inventing a home for it would misfile someone's
 * data — and the count is returned so the caller can notice.
 */
export async function buildExportPayload(ctx: AuthContext): Promise<{
    version: number;
    weight?: number;
    weightUpdatedAt?: number;
    /** `null` = explicitly "no overrides", absent = this account never said. */
    pkParams?: unknown;
    pkParamsUpdatedAt?: number;
    medPlan?: unknown[];
    medPlanUpdatedAt?: number;
    /** When the user deliberately removed every plan; absent/0 means it still stands. */
    medPlanClearedAt?: number;
    modes: Record<Mode, {
        events: unknown[];
        labResults: unknown[];
        doseTemplates: unknown[];
        quickDoses: unknown[];
        journal: unknown[];
        deletions: {
            events: Record<string, number>;
            labResults: Record<string, number>;
            doseTemplates: Record<string, number>;
            quickDoses: Record<string, number>;
            journal: Record<string, number>;
        };
    }>;
    appState: Record<string, unknown> | null;
    /** Records this version could not file. Non-zero only against a newer client. */
    unknown: number;
}> {
    const [all, userSettings] = await Promise.all([
        RecordService.all(ctx),
        settings.get(ctx.userId),
    ]);

    const modeFor = () => ({
        events: [] as unknown[],
        labResults: [] as unknown[],
        doseTemplates: [] as unknown[],
        quickDoses: [] as unknown[],
        journal: [] as unknown[],
        // Every kind a client may tombstone, including quickDoses. The reader below
        // checks the deletion keys rather than a list, so what matters is that
        // the shape is complete: a kind missing here is not carried, and its deletion
        // record is folded into `unknown` and dropped. Grouped with the arrays above
        // in the same order so the two halves stay visibly parallel.
        deletions: {
            events: {} as Record<string, number>,
            labResults: {} as Record<string, number>,
            doseTemplates: {} as Record<string, number>,
            quickDoses: {} as Record<string, number>,
            journal: {} as Record<string, number>,
        },
    });

    const modes: Record<Mode, ReturnType<typeof modeFor>> = {
        transfem: modeFor(),
        transmasc: modeFor(),
    };

    // The record store's copy of each scalar is the fallback; the settings row is
    // authoritative and is overlaid below. A record that says nothing about a
    // scalar leaves the row's answer standing (see `SETTINGS_SCALARS`).
    let weight: number | undefined;
    let weightUpdatedAt: number | undefined;
    let pkParams: unknown;
    let pkParamsUpdatedAt: number | undefined;
    let medPlan: unknown[] | undefined;
    let medPlanUpdatedAt: number | undefined;
    let medPlanClearedAt: number | undefined;
    let unknown = 0;

    for (const record of all.records) {
        const parts = record.id.split(':');
        const head = parts[0];
        const mode = parts[1] as Mode;

        if (MODES.includes(mode)) {
            const block = modes[mode];
            const collection = specForPrefix(head)?.deletionKind;
            if (collection) {
                block[collection].push(record.data);
                continue;
            }
            if (head === 'del') {
                const kind = parts[2] as keyof ReturnType<typeof modeFor>['deletions'];
                if (Object.hasOwn(block.deletions, kind)) {
                    block.deletions[kind] = { ...(record.data as Record<string, number>) };
                    continue;
                }
            }
        }

        if (head === 'scalar') {
            const body = record.data as { value?: unknown; stamp?: unknown; clearedAt?: unknown } | null;
            const stamp = typeof body?.stamp === 'number' && Number.isFinite(body.stamp) ? body.stamp : 0;
            if (parts[1] === 'weight') {
                if (typeof body?.value === 'number') weight = body.value;
                continue;
            }
            if (parts[1] === 'pkParams') {
                // `undefined` must stay distinguishable from `null`: the first means
                // this payload never mentioned the overrides, the second that the
                // user cleared them. Collapsing the two would resurrect a clear.
                if (body?.value !== undefined || body?.stamp !== undefined) {
                    pkParams = body?.value ?? null;
                    pkParamsUpdatedAt = stamp;
                }
                continue;
            }
            if (parts[1] === 'medPlan') {
                if (Array.isArray(body?.value)) {
                    medPlan = body.value;
                    medPlanUpdatedAt = stamp;
                    // Carried so an export can tell "the user removed every plan" from
                    // "this account never had one" — the same distinction the client
                    // merge relies on.
                    medPlanClearedAt = typeof body?.clearedAt === 'number' && Number.isFinite(body.clearedAt)
                        ? body.clearedAt
                        : 0;
                }
                continue;
            }
            // The app's settings bag is not taken from here: it is the sealed
            // `scalar:appSettings` record, and `appStateForRead` below is where it is
            // read. The settings row's `app_state` is only a projection of it.
            if (parts[1] === 'appSettings') continue;
        }

        unknown += 1;
    }

    // The settings row is authoritative for every settings-class scalar, and it is
    // where the settings routes and the agent tools write theirs. `settingsScalars`
    // is the list the record path absorbs into, so this export cannot name a scalar
    // the write half does not know (see `SETTINGS_SCALARS`).
    const fromRow = settingsScalars(userSettings);
    if (typeof fromRow.weight === 'number') {
        weight = fromRow.weight;
        weightUpdatedAt = typeof fromRow.weightUpdatedAt === 'number' ? fromRow.weightUpdatedAt : undefined;
    }
    if (fromRow.pkParams !== undefined) {
        pkParams = fromRow.pkParams;
        pkParamsUpdatedAt = typeof fromRow.pkParamsUpdatedAt === 'number' ? fromRow.pkParamsUpdatedAt : undefined;
    }

    // The whole sealed bag — never the row's filtered projection. See `appStateForRead`.
    const appState = (await appStateForRead(ctx, userSettings)) as
        | { modes?: Record<string, { doseTemplates?: unknown[]; quickDoses?: unknown[] }> }
        | null;
    if (appState?.modes) {
        for (const mode of MODES) {
            const block = appState.modes[mode];
            if (!block) continue;
            // Independent `tpl:*` / `quick:*` rows are authoritative; only fall back to
            // legacy `appState.modes` copies when no independent rows exist for that mode.
            if (modes[mode].doseTemplates.length === 0 && Array.isArray(block.doseTemplates)) {
                modes[mode].doseTemplates = block.doseTemplates;
            }
            if (modes[mode].quickDoses.length === 0 && Array.isArray(block.quickDoses)) {
                modes[mode].quickDoses = block.quickDoses;
            }
        }
    }

    return {
        // 3 adds the journal collection to each mode block. A v2 reader drops it
        // (it reads by shape), so the bump is what tells the two apart.
        version: 3,
        ...(weight != null ? { weight } : {}),
        ...(weightUpdatedAt !== undefined ? { weightUpdatedAt } : {}),
        ...(pkParams !== undefined ? { pkParams, pkParamsUpdatedAt } : {}),
        ...(medPlan !== undefined ? { medPlan, medPlanUpdatedAt, medPlanClearedAt: medPlanClearedAt ?? 0 } : {}),
        modes,
        appState,
        unknown,
    };
}

/**
 * The settings-class scalars as the app's payload names them, for the records read.
 *
 * Two readers exist for one account's state: `/api/records` pages the records the
 * app writes, and this returns the settings row that a settings route or an agent
 * writes. The app's own read is the first, so without this an agent could change
 * the HRT mode, the calibration, the timezone or the PK overrides and the browser
 * would never hear — the same shape of gap the weight bridge closed for the model.
 */
export async function buildSettingsScalars(ctx: AuthContext): Promise<Record<string, unknown>> {
    const row = await settings.get(ctx.userId);
    const out = settingsScalars(row);
    // The bag is the whole sealed copy, not the row's plaintext projection — see
    // `appStateForRead`. It rides here as well as with the records so a reader that
    // only looks at this field still gets the account's preferences intact.
    const appState = await appStateForRead(ctx, row);
    if (appState) out.appState = appState;
    return out;
}
