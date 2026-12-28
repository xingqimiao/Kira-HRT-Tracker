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
} from '../../../logic';
import type { PkEngine } from '../../engine/registry';

interface UsePkSimulationParams {
    events: DoseEvent[];
    labResults: LabResult[];
    weight: number;
    pkParams: PKCustomParams | null;
    activeEngine: PkEngine;
    calibrationMethod: CalibrationMethod;
    calibrationHistoryMode: CalibrationHistoryMode;
    calibrationRouteIsolation: boolean;
    isTransmasc: boolean;
    currentTime: Date;
}

/**
 * Runs PK simulation, personal lab calibration, per-dose isolated peaks, and
 * instantaneous E2/T readouts against the active engine.
 */
export function usePkSimulation({
    events,
    labResults,
    weight,
    pkParams,
    activeEngine,
    calibrationMethod,
    calibrationHistoryMode,
    calibrationRouteIsolation,
    isTransmasc,
    currentTime,
}: UsePkSimulationParams) {
    const simulation = useMemo<SimulationResult | null>(() => {
        if (events.length === 0) return null;
        return activeEngine.runSimulation(events, weight);
    }, [events, weight, pkParams, activeEngine]);

    const calibration = useMemo(() => {
        return activeEngine.computeCalibration(simulation, events, weight, labResults, calibrationMethod, calibrationHistoryMode, calibrationRouteIsolation);
    }, [simulation, events, weight, labResults, calibrationMethod, calibrationHistoryMode, calibrationRouteIsolation, activeEngine]);

    const calibrationFn = calibration.factorFn;
    const calibrationOffsetFn = calibration.offsetFn;

    const calibrateFor = useCallback(
        (m: CalibrationMethod, hm: CalibrationHistoryMode) =>
            activeEngine.computeCalibration(simulation, events, weight, labResults, m, hm, calibrationRouteIsolation),
        [simulation, events, weight, labResults, calibrationRouteIsolation, activeEngine],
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
            const sim = activeEngine.runSimulation([e], weight);
            const series = isTransmasc ? sim?.concNGdL_T : sim?.concPGmL_E2;
            out[e.id] = series && series.length ? Math.max(...series) : 0;
        }
        return out;
    }, [events, weight, pkParams, activeEngine, isTransmasc]);

    const currentLevel = useMemo(() => {
        if (!simulation) return 0;
        const h = currentTime.getTime() / 3600000;
        const baseE2 = activeEngine.interpolateConcentration_E2(simulation, h) || 0;
        return baseE2 * calibrationFn(h) + (calibrationOffsetFn?.(h) ?? 0);
    }, [simulation, currentTime, calibrationFn, calibrationOffsetFn, activeEngine]);

    const currentT = useMemo(() => {
        if (!simulation) return 0;
        const h = currentTime.getTime() / 3600000;
        return activeEngine.interpolateConcentration_T(simulation, h) || 0;
    }, [simulation, currentTime, activeEngine]);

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
