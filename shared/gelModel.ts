/**
 * Native advanced estradiol gel modeling shared by frontend (`logic.ts`) and server.
 *
 * Platform-neutral: zero browser globals, zero Node imports.
 *
 * Models four clinical transdermal-gel modifiers on top of the built-in site
 * bioavailability & clearance parameters so user PK overrides remain in force:
 *   1. Product formulation & concentration (Oestrogel / Estreva / EstroGel / Divigel / DIY + custom ids >= 1000)
 *   2. Areal dose density soft-saturation (Maturitas; neutral on scrotal skin)
 *   3. Co-applied topical products (EstroGel label priors: sunscreen 0.84x, moisturizer 1.38x)
 *   4. Early site wash-off (2-segment surface -> skin reservoir -> plasma cascade,
 *      retaining ~75% exposure on a 1 h wash to match EstroGel -22% / Divigel -30% labels)
 */

export interface GelProductSpec {
    id: number;
    name?: string;
    nameKey?: string;
    /** mg per mL of gel (0.06% = 0.6). */
    concentrationMGmL: number;
    /** Labelled application area in cm^2. */
    defaultAreaCM2: number;
    /** Reference dose in mg for areal density normalization. */
    refDoseMG: number;
    kPenBase: number;
    kLoss: number;
    kRel: number;
    color?: string;
}

/** Reference absorbed fraction for Oestrogel (0.140 / (0.140 + 1.260) = 0.10). */
const BASELINE_REF_FRAC = 0.10;
/** Surface penetration+loss timescale (h^-1) for wash-off truncation (~30 min drying). */
const SURFACE_LAMBDA_H = 1.4;
/** Soft-saturation half-point for areal dose density sigma = dose/area (mg/cm^2) at 1.0 mg/mL. */
const GEL_SIGMA_SAT = 0.008;
const GEL_CONC_REF = 1.0;

export const GEL_CUSTOM_ID_BASE = 1000;

export const GEL_PRESET_SPECS: readonly GelProductSpec[] = [
    { id: 1, nameKey: 'gel.product.oestrogel', concentrationMGmL: 0.6, defaultAreaCM2: 750, refDoseMG: 1.5, kPenBase: 0.140, kLoss: 1.260, kRel: 0.022, color: '#ec4899' },
    { id: 2, nameKey: 'gel.product.estreva',   concentrationMGmL: 1.0, defaultAreaCM2: 400, refDoseMG: 1.5, kPenBase: 0.154, kLoss: 1.246, kRel: 0.022, color: '#f43f5e' },
    { id: 3, nameKey: 'gel.product.estrogel',  concentrationMGmL: 0.6, defaultAreaCM2: 750, refDoseMG: 1.5, kPenBase: 0.140, kLoss: 1.260, kRel: 0.022, color: '#d946ef' },
    { id: 4, nameKey: 'gel.product.divigel',   concentrationMGmL: 1.0, defaultAreaCM2: 200, refDoseMG: 1.0, kPenBase: 0.168, kLoss: 1.232, kRel: 0.024, color: '#a855f7' },
    { id: 5, nameKey: 'gel.product.diy',       concentrationMGmL: 1.0, defaultAreaCM2: 400, refDoseMG: 2.0, kPenBase: 0.112, kLoss: 1.288, kRel: 0.022, color: '#8b5cf6' },
];

const GEL_PALM_AREA_CM2 = 175;

/** Coverage template index -> fixed area in cm^2, or null to follow product default. */
const GEL_COVERAGE_FIXED_CM2: readonly (number | null)[] = [
    null,                  // 0: product default
    1 * GEL_PALM_AREA_CM2, // 1: palm1 (175)
    2 * GEL_PALM_AREA_CM2, // 2: palm2 (350)
    3 * GEL_PALM_AREA_CM2, // 3: palm3 (525)
    200,                   // 4: thigh (Divigel single thigh anchor)
    750,                   // 5: arm (EstroGel single arm anchor)
    1500,                  // 6: arms2 (both arms)
];

const GEL_COAPPLICATION_FACTORS: readonly number[] = [
    1.0,  // 0: none
    0.84, // 1: sunscreen (-16% AUC)
    1.38, // 2: moisturizer (+38% AUC)
];

let customGelProducts: GelProductSpec[] = [];

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/**
 * Validate and clamp untrusted custom gel product entries (ids >= 1000).
 * Rejects entries without finite positive kinetics so malformed sync/share
 * payloads can never inject NaN/Infinity into curves.
 */
export function sanitizeGelProducts(raw: unknown): GelProductSpec[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<number>();
    const out: GelProductSpec[] = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const v = item as Record<string, unknown>;
        const id = v.id;
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < GEL_CUSTOM_ID_BASE || seen.has(id)) continue;
        const name = typeof v.name === 'string' ? v.name.trim() : '';
        if (!name) continue;
        const kPenBase = v.kPenBase;
        const kLoss = v.kLoss;
        const kRel = v.kRel;
        if (
            typeof kPenBase !== 'number' || !Number.isFinite(kPenBase) || kPenBase <= 0 ||
            typeof kLoss !== 'number' || !Number.isFinite(kLoss) || kLoss <= 0 ||
            typeof kRel !== 'number' || !Number.isFinite(kRel) || kRel <= 0
        ) {
            continue;
        }
        const concRaw = typeof v.concentrationMGmL === 'number' && Number.isFinite(v.concentrationMGmL) && v.concentrationMGmL > 0
            ? v.concentrationMGmL : 1.0;
        const areaRaw = typeof v.defaultAreaCM2 === 'number' && Number.isFinite(v.defaultAreaCM2) && v.defaultAreaCM2 > 0
            ? v.defaultAreaCM2 : 400;
        const refDoseRaw = typeof v.refDoseMG === 'number' && Number.isFinite(v.refDoseMG) && v.refDoseMG > 0
            ? v.refDoseMG : 1.5;
        seen.add(id);
        out.push({
            id,
            name,
            concentrationMGmL: clamp(concRaw, 0.05, 50),
            defaultAreaCM2: clamp(areaRaw, 20, 5000),
            refDoseMG: clamp(refDoseRaw, 0.05, 20),
            kPenBase: clamp(kPenBase, 0.001, 10),
            kLoss: clamp(kLoss, 0.001, 10),
            kRel: clamp(kRel, 0.002, 0.5),
            ...(typeof v.color === 'string' && v.color.trim() ? { color: v.color.trim() } : {}),
        });
    }
    return out;
}

export function setCustomGelProducts(raw: unknown): void {
    customGelProducts = sanitizeGelProducts(raw);
}

export function getGelProductCatalogue(): readonly GelProductSpec[] {
    return customGelProducts;
}

/**
 * Synchronously run `fn` with an account's custom gel catalogue installed, then
 * restore the prior catalogue. Used by the server so concurrent accounts never
 * leak custom product definitions across requests.
 */
export function withGelProductCatalogue<T>(raw: unknown, fn: () => T): T {
    const previous = customGelProducts;
    setCustomGelProducts(raw);
    try {
        return fn();
    } finally {
        customGelProducts = previous;
    }
}

export function getGelProductById(id: number | undefined): GelProductSpec {
    if (typeof id === 'number' && Number.isFinite(id)) {
        const preset = GEL_PRESET_SPECS.find(p => p.id === id);
        if (preset) return preset;
        const custom = customGelProducts.find(p => p.id === id);
        if (custom) return custom;
    }
    return GEL_PRESET_SPECS[0];
}

export function resolveGelCoverageArea(
    coverageIdx: number | undefined,
    product: GelProductSpec,
    manualAreaCM2?: number,
): number {
    const manualOK = typeof manualAreaCM2 === 'number' && Number.isFinite(manualAreaCM2) && manualAreaCM2 > 0;
    if (typeof coverageIdx === 'number' && Number.isFinite(coverageIdx)) {
        const idx = Math.round(coverageIdx);
        if (idx >= 0 && idx < GEL_COVERAGE_FIXED_CM2.length) {
            const fixed = GEL_COVERAGE_FIXED_CM2[idx];
            return fixed !== null ? fixed : product.defaultAreaCM2;
        }
        return manualOK ? manualAreaCM2! : product.defaultAreaCM2;
    }
    return manualOK ? manualAreaCM2! : product.defaultAreaCM2;
}

export function gelCoApplicationFactor(coAppliedRaw: number | undefined): number {
    if (typeof coAppliedRaw !== 'number' || !Number.isFinite(coAppliedRaw)) return 1.0;
    const idx = Math.round(coAppliedRaw);
    if (idx < 0 || idx >= GEL_COAPPLICATION_FACTORS.length) return 1.0;
    return GEL_COAPPLICATION_FACTORS[idx];
}

/**
 * Relative product bioavailability factor anchored to Oestrogel = 1.0.
 * Clamped to [0.3, 3.0] so extreme custom kinetics stay physically bounded.
 */
export function gelProductBioFactor(product: GelProductSpec): number {
    const denom = product.kPenBase + product.kLoss;
    if (denom <= 0) return 1.0;
    const refFrac = product.kPenBase / denom;
    return clamp(refFrac / BASELINE_REF_FRAC, 0.3, 3.0);
}

/**
 * Maturitas soft-saturation areal dose density factor.
 * Larger application area lowers sigma = dose/area and increases fractional uptake.
 * Neutral (1.0) on scrotal skin where area is unmeasurable.
 */
export function gelDensityFactor(
    product: GelProductSpec,
    doseMG: number,
    areaCM2: number,
    isScrotal: boolean,
): number {
    if (isScrotal || !Number.isFinite(doseMG) || doseMG <= 0) return 1.0;
    const area = Number.isFinite(areaCM2) && areaCM2 > 0 ? areaCM2 : product.defaultAreaCM2;
    if (area <= 0 || product.defaultAreaCM2 <= 0) return 1.0;
    const sigma = doseMG / area;
    const sigmaRef = product.refDoseMG / product.defaultAreaCM2;
    const concRel = product.concentrationMGmL > 0 ? product.concentrationMGmL / GEL_CONC_REF : 1.0;
    const sigmaSat = GEL_SIGMA_SAT * concRel;
    if (sigmaSat <= 0) return 1.0;
    return clamp((1 + sigmaRef / sigmaSat) / (1 + sigma / sigmaSat), 0.5, 2.0);
}

export interface GelExtrasLike {
    gelProductId?: number;
    gelCoverage?: number;
    areaCM2?: number;
    gelCoApplied?: number;
    gelWashAfterH?: number;
}

/**
 * True when a gel record carries any non-default advanced gel parameter.
 * Records without these stay on the unmodified built-in curve (zero drift).
 */
export function hasAdvancedGelExtras(extras: GelExtrasLike | undefined): boolean {
    if (!extras) return false;
    if (typeof extras.gelProductId === 'number' && Number.isFinite(extras.gelProductId) && extras.gelProductId !== 1) return true;
    if (typeof extras.gelCoverage === 'number' && Number.isFinite(extras.gelCoverage) && Math.round(extras.gelCoverage) > 0) return true;
    if (typeof extras.areaCM2 === 'number' && Number.isFinite(extras.areaCM2) && extras.areaCM2 > 0) return true;
    if (typeof extras.gelCoApplied === 'number' && Number.isFinite(extras.gelCoApplied) && Math.round(extras.gelCoApplied) > 0) return true;
    if (typeof extras.gelWashAfterH === 'number' && Number.isFinite(extras.gelWashAfterH) && extras.gelWashAfterH > 0) return true;
    return false;
}

/**
 * Effective bioavailability multiplier combining product, areal dose density,
 * and co-applied topical product factors.
 */
export function resolveAdvancedGelBioFactor(
    extras: GelExtrasLike | undefined,
    doseMG: number,
    isScrotal: boolean,
): number {
    if (!hasAdvancedGelExtras(extras)) return 1.0;
    const product = getGelProductById(extras?.gelProductId);
    const area = resolveGelCoverageArea(extras?.gelCoverage, product, extras?.areaCM2);
    const prodFactor = gelProductBioFactor(product);
    const density = gelDensityFactor(product, doseMG, area, isScrotal);
    const coApp = gelCoApplicationFactor(extras?.gelCoApplied);
    return prodFactor * density * coApp;
}

/**
 * Effective skin-reservoir release rate (h^-1). Uses the caller's built-in
 * `baseK1` scaled by any product-specific `kRel` ratio (Divigel 0.024 vs 0.022,
 * or a custom product's configured `kRel`), keeping user `e2_gel_k1` overrides active.
 */
export function resolveAdvancedGelK1(
    extras: GelExtrasLike | undefined,
    baseK1: number,
): number {
    if (!hasAdvancedGelExtras(extras)) return baseK1;
    const product = getGelProductById(extras?.gelProductId);
    const ratio = clamp(product.kRel / 0.022, 0.3, 3.0);
    return baseK1 * ratio;
}

function separateEigs(a: number, b: number, c: number): [number, number, number] {
    const eps = 1e-6;
    let x = a;
    let y = b;
    let z = c;
    if (Math.abs(x - y) < eps) y += eps;
    if (Math.abs(x - z) < eps) z += eps;
    if (Math.abs(y - z) < eps) z += eps;
    return [x, y, z];
}

function gelCentral3(doseEffMG: number, l1: number, l2: number, l3: number, t: number): number {
    const [a, b, c] = separateEigs(l1, l2, l3);
    const e1 = Math.exp(-a * t) / ((b - a) * (c - a));
    const e2 = Math.exp(-b * t) / ((a - b) * (c - b));
    const e3 = Math.exp(-c * t) / ((a - c) * (b - c));
    return doseEffMG * l1 * l2 * (e1 + e2 + e3);
}

function gelSkin2(doseEffMG: number, l1: number, l2: number, t: number): number {
    const a = l1;
    const b = Math.abs(l1 - l2) < 1e-6 ? l2 + 1e-6 : l2;
    return doseEffMG * l1 * (Math.exp(-a * t) - Math.exp(-b * t)) / (b - a);
}

/**
 * Two-segment layered gel amount (mg in central compartment) when a wash-off
 * time `washAfterH > 0` is recorded:
 *   Surface (l1 = 1.4/h) -> Skin reservoir (l2 = k1) -> Plasma (l3 = ke)
 * At `t = washAfterH`, remaining surface film is washed away while estradiol
 * already partitioned into the stratum corneum continues releasing at `l2`.
 */
export function gelWashedCentralAmount(
    tau: number,
    doseMG: number,
    F: number,
    k1: number,
    ke: number,
    washAfterH: number,
): number {
    if (!Number.isFinite(tau) || !Number.isFinite(doseMG) || !Number.isFinite(F) ||
        !Number.isFinite(k1) || !Number.isFinite(ke) || !Number.isFinite(washAfterH)) return 0;
    if (tau <= 0 || doseMG <= 0 || F <= 0 || k1 <= 0 || ke <= 0 || washAfterH <= 0) return 0;
    const doseEff = doseMG * F;
    const l1 = SURFACE_LAMBDA_H;
    const l2 = k1;
    const l3 = ke;
    if (tau <= washAfterH) {
        return Math.max(0, gelCentral3(doseEff, l1, l2, l3, tau));
    }
    const mSkinWash = gelSkin2(doseEff, l1, l2, washAfterH);
    const mcWash = gelCentral3(doseEff, l1, l2, l3, washAfterH);
    const s = tau - washAfterH;
    const b = l2;
    const c = Math.abs(l2 - l3) < 1e-6 ? l3 + 1e-6 : l3;
    const mc = mcWash * Math.exp(-c * s) + l2 * mSkinWash * (Math.exp(-b * s) - Math.exp(-c * s)) / (c - b);
    return Math.max(0, mc);
}
