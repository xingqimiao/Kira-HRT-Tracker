import { useMemo, useCallback } from 'react';
import {
    DoseEvent,
    Route,
    SimulationResult,
    LabResult,
    CalibrationMethod,
    CalibrationHistoryMode,
    PKCustomParams,
    isAntiandrogen,
    runSimulation,
    computeCalibration,
    interpolateConcentration_E2,
    interpolateConcentration_T,
} from '../../../logic';

interface UsePkSimulationParams {
    events: DoseEvent[];
    labResults: LabResult[];
    weight: number;
    pkParams: PKCustomParams | null;
    gelCatalogueRev?: number;
    calibrationMethod: CalibrationMethod;
    calibrationHistoryMode: CalibrationHistoryMode;
    calibrationRouteIsolation: boolean;
    isTransmasc: boolean;
    currentTime: Date;
}

/**
 * Runs PK simulation, personal lab calibration, per-dose isolated peaks, and
 * instantaneous E2/T readouts against the built-in PK engine.
 */
export function usePkSimulation({
    events,
    labResults,
    weight,
    pkParams,
    gelCatalogueRev = 0,
    calibrationMethod,
    calibrationHistoryMode,
    calibrationRouteIsolation,
    isTransmasc,
    currentTime,
}: UsePkSimulationParams) {
    const simulation = useMemo<SimulationResult | null>(() => {
        if (events.length === 0) return null;
        return runSimulation(events, weight);
    }, [events, weight, pkParams, gelCatalogueRev]);

    const calibration = useMemo(() => {
        return computeCalibration(simulation, events, weight, labResults, calibrationMethod, calibrationHistoryMode, calibrationRouteIsolation);
    }, [simulation, events, weight, labResults, calibrationMethod, calibrationHistoryMode, calibrationRouteIsolation]);

    const calibrationFn = calibration.factorFn;
    const calibrationOffsetFn = calibration.offsetFn;

    const calibrateFor = useCallback(
        (m: CalibrationMethod, hm: CalibrationHistoryMode) =>
            computeCalibration(simulation, events, weight, labResults, m, hm, calibrationRouteIsolation),
        [simulation, events, weight, labResults, calibrationRouteIsolation],
    );

    const dosePeaks = useMemo(() => {
        const out: Record<string, number> = {};
        const recent = events
            .filter(e => e.route !== Route.patchRemove)
            .slice()
            .sort((a, b) => b.timeH - a.timeH)
            .slice(0, 16);
        for (const e of recent) {
            if (isAntiandrogen(e.ester)) { out[e.id] = 0; continue; }
            const sim = runSimulation([e], weight);
            const series = isTransmasc ? sim?.concNGdL_T : sim?.concPGmL_E2;
            out[e.id] = series && series.length ? Math.max(...series) : 0;
        }
        return out;
    }, [events, weight, pkParams, gelCatalogueRev, isTransmasc]);

    const currentLevel = useMemo(() => {
        if (!simulation) return 0;
        const h = currentTime.getTime() / 3600000;
        const baseE2 = interpolateConcentration_E2(simulation, h) || 0;
        return baseE2 * calibrationFn(h) + (calibrationOffsetFn?.(h) ?? 0);
    }, [simulation, currentTime, calibrationFn, calibrationOffsetFn]);

    const currentT = useMemo(() => {
        if (!simulation) return 0;
        const h = currentTime.getTime() / 3600000;
        return interpolateConcentration_T(simulation, h) || 0;
    }, [simulation, currentTime]);

    return {
        simulation,
        calibration,
        calibrationFn,
        calibrationOffsetFn,
        calibrateFor,
        dosePeaks,
        currentLevel,
        currentT,
    };
}
