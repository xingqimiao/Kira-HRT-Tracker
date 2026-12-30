/**
 * Self-check for the foreign-import adapters.
 *
 *   node scripts/check-foreign-import.mjs
 *
 * Covers recognition (every source, plus the two negative cases), the Transmtf
 * conversion, and a **real** Featherline envelope round trip — the module's
 * Argon2id + AES-GCM + gzip path is exercised end to end here rather than described,
 * because a byte offset or an AAD mistake would produce a plausible-looking
 * "wrong password" at runtime and nothing else would catch it.
 */
import assert from 'node:assert/strict'
import { argon2id } from 'hash-wasm'

import { detectForeignFormat, convertForeignPayload } from '../src/utils/backup/foreignImport.ts'
import { isFeatherlineBackup, decryptFeatherline, mapFeatherlineSnapshot, FeatherlineError } from '../src/utils/backup/featherlineBackup.ts'

let pass = 0
const check = (name, fn) => {
    try {
        fn()
        pass++
        console.log(`ok    ${name}`)
    } catch (e) {
        console.error(`FAIL  ${name}\n      ${e.message}`)
        process.exitCode = 1
    }
}
const checkAsync = async (name, fn) => {
    try {
        await fn()
        pass++
        console.log(`ok    ${name}`)
    } catch (e) {
        console.error(`FAIL  ${name}\n      ${e.message}`)
        process.exitCode = 1
    }
}

// ── Recognition ──────────────────────────────────────────────────────────────

check('our own file is recognised by its format marker', () => {
    const d = detectForeignFormat(JSON.stringify({ format: 'kira-hrt', meta: { version: 3 }, events: [] }))
    assert.equal(d.source, 'kira')
    assert.equal(d.encrypted, false)
})

check('a pre-marker Kira export still lands (its shape is the fallback)', () => {
    // Our own v2/v3 files written before `format` existed carry `modes`.
    const d = detectForeignFormat(JSON.stringify({ meta: { version: 3 }, mode: 'transfem', modes: {}, events: [] }))
    assert.equal(d.source, 'oyama', 'indistinguishable from Oyama by shape alone — which is why the marker exists')
    assert.equal(d.problem, undefined)
})

check('Transmtf is recognised by gelProducts', () => {
    const d = detectForeignFormat(JSON.stringify({ weight: 60, events: [], labResults: [], gelProducts: [] }))
    assert.equal(d.source, 'transmtf')
})

check("Oyama's multi-mode shape is recognised", () => {
    const d = detectForeignFormat(JSON.stringify({ mode: 'transfem', modes: { transfem: {} }, doseTemplates: [] }))
    assert.equal(d.source, 'oyama')
})

check('a password envelope is flagged encrypted, and its iter presence reported', () => {
    const ours = detectForeignFormat(JSON.stringify({ encrypted: true, iv: 'a', salt: 'b', iter: 600000, data: 'c' }))
    assert.equal(ours.encrypted, true)
    assert.equal(ours.hasIter, true)
    const transmtf = detectForeignFormat(JSON.stringify({ encrypted: true, iv: 'a', salt: 'b', data: 'c' }))
    assert.equal(transmtf.encrypted, true)
    assert.equal(transmtf.hasIter, false, 'Transmtf writes no iter; decryptData reads it at its 100000 default')
})

check('a bare array is our v1 events-only export', () => {
    const d = detectForeignFormat(JSON.stringify([{ timeH: 1, doseMG: 1, route: 'oral', ester: 'E2' }]))
    assert.equal(d.source, 'kira')
})

check('unparseable text reports unreadable, and is not a silent pass', () => {
    const d = detectForeignFormat('this is not json at all')
    assert.equal(d.source, null)
    assert.equal(d.problem, 'unreadable')
})

check('our compression envelope is passed through, not rejected', () => {
    // `{c: "..."}` must reach the existing decompression path. If recognition
    // claimed it as unrecognised, compression would break.
    const d = detectForeignFormat(JSON.stringify({ c: 'H4sIAAAA' }))
    assert.equal(d.source, null)
    assert.equal(d.problem, undefined, 'no problem flag — the caller decides')
})

check('Featherline is recognised from its magic bytes, not from text', () => {
    const bytes = new Uint8Array([0x48, 0x52, 0x54, 0x42, 0x4b, 0x50, 0x31, 3, 2, 1, 1])
    const d = detectForeignFormat(bytes)
    assert.equal(d.source, 'featherline')
    assert.equal(d.encrypted, true)
    assert.ok(d.bytes)
})

// ── Conversion ───────────────────────────────────────────────────────────────

check('Transmtf conversion hands the gel catalogue back beside the payload', () => {
    const { payload, gelProducts } = convertForeignPayload(
        { weight: 60, events: [{ timeH: 1 }], labResults: [], gelProducts: [{ id: 1000 }, { id: 1001 }] },
        'transmtf',
    )
    assert.equal(gelProducts.length, 2, 'the catalogue is returned, not dropped')
    assert.ok(!('gelProducts' in payload), 'but it must not reach the record reader')
    assert.ok('events' in payload && 'weight' in payload, 'everything else is kept')
})

check('Transmtf with no custom products returns no catalogue', () => {
    const { gelProducts, skipped } = convertForeignPayload({ weight: 60, events: [], gelProducts: [] }, 'transmtf')
    assert.equal(gelProducts, undefined)
    assert.equal(skipped.gelProducts, undefined)
})

check('an Oyama payload passes through untouched', () => {
    const input = { mode: 'transfem', modes: { transfem: { events: [{ timeH: 5 }] } }, events: [{ timeH: 5 }] }
    const { payload, skipped } = convertForeignPayload(input, 'oyama')
    assert.deepEqual(payload, input, 'byte-identical: converting a shape that already matches is where divergence starts')
    assert.deepEqual(skipped, {})
})

// ── Featherline: a real round trip ───────────────────────────────────────────

const MAGIC = 'HRTBKP1'
const enc = new TextEncoder()

/** Build a v3 envelope exactly as BackupCrypto.kt writes one. */
function buildFeatherlineFile(jsonText, password, { iterations = 3, memoryKib = 65536, parallelism = 1 } = {}) {
    const salt = crypto.getRandomValues(new Uint8Array(16))
    const nonce = crypto.getRandomValues(new Uint8Array(12))
    const hashLength = 32
    const raw = enc.encode(jsonText)

    const header = new Uint8Array(37 + salt.length + nonce.length)
    const dv = new DataView(header.buffer)
    let at = 0
    for (const ch of MAGIC) header[at++] = ch.charCodeAt(0)
    header[at++] = 3           // container version
    header[at++] = 2           // KDF: Argon2id
    header[at++] = 1           // cipher: AES-256-GCM
    header[at++] = 1           // compression: gzip
    dv.setUint32(at, 0); at += 4          // uncompressed length, high word
    dv.setUint32(at, raw.length); at += 4 // …low word
    dv.setInt32(at, iterations); at += 4
    dv.setInt32(at, memoryKib); at += 4
    dv.setInt32(at, parallelism); at += 4
    dv.setInt32(at, hashLength); at += 4
    header[at++] = salt.length
    header[at++] = nonce.length
    header.set(salt, at); at += salt.length
    header.set(nonce, at); at += nonce.length

    return (async () => {
        const compressed = new Uint8Array(await new Response(
            new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip')),
        ).arrayBuffer())
        const keyBytes = await argon2id({
            password, salt, parallelism, iterations, memorySize: memoryKib, hashLength, outputType: 'binary',
        })
        const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt'])
        const ct = new Uint8Array(await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv: nonce, additionalData: header }, key, compressed,
        ))
        const file = new Uint8Array(header.length + ct.length)
        file.set(header, 0)
        file.set(ct, header.length)
        return file
    })()
}

const sampleSnapshot = JSON.stringify({
    snapshotVersion: 6,
    app: { packageName: 'com.mkx.hrttracker' },
    userProfile: { weightKg: 70.5 },
    medicines: [
        { uuid: 'm1', preparationType: 'PILL', strengthMgPerTablet: 2, medicationKey: 'ESTRADIOL_VALERATE' },
        { uuid: 'm2', preparationType: 'IMPORTED_INJECTION', strengthMgPerVial: 5, medicationKey: 'ESTRADIOL_ENANTHATE' },
        // A real export's value: the strength is reconstructed rather than stored, so
        // a 12.5 mg tablet arrives carrying float noise. Taken verbatim from a backup
        // so the rounding is tested against the thing it exists for.
        { uuid: 'm3', preparationType: 'PILL', strengthMgPerTablet: 12.499934062706513, medicationKey: 'CYPROTERONE_ACETATE' },
    ],
    medicationLogs: [
        { uuid: 'd1', medicineUuid: 'm1', applicationType: 'SUBLINGUAL', count: 1, appliedAtEpochMillis: 1735689600000 },
        { uuid: 'd2', medicineUuid: 'm1', applicationType: 'SUBLINGUAL', tabletFractionNumerator: 1, tabletFractionDenominator: 2, count: 1, appliedAtEpochMillis: 1735776000000 },
        { uuid: 'd3', medicineUuid: 'm2', applicationType: 'INJECTION', count: 1, appliedAtEpochMillis: 1735862400000 },
        { uuid: 'd4', medicineUuid: 'm2', applicationType: 'SOMETHING_WE_DO_NOT_SUPPORT', count: 1, appliedAtEpochMillis: 1735948800000 },
        { uuid: 'd5', medicineUuid: 'm3', applicationType: 'ORAL', count: 1, appliedAtEpochMillis: 1736035200000 },
    ],
    bloodTestPanels: [
        { uuid: 'p1', collectedAtInstantEpochMillis: 1735689600000, results: [
            { builtinAnalyteKey: 'e2', value: 367.1, unitSnapshot: 'pmol_l' },
            { builtinAnalyteKey: 'prl', value: 210, unitSnapshot: 'ng_ml' },
        ] },
        { uuid: 'p2', collectedAtInstantEpochMillis: 1735776000000, results: [
            { builtinAnalyteKey: 'alt', value: 22, unitSnapshot: 'u_l' },
        ] },
    ],
})

const ROUND_TRIP_PASSWORD = 'correct horse battery staple'

await checkAsync('a Featherline envelope decrypts back to its exact snapshot', async () => {
    const file = await buildFeatherlineFile(sampleSnapshot, ROUND_TRIP_PASSWORD)
    assert.equal(isFeatherlineBackup(file), true)
    const json = await decryptFeatherline(file, ROUND_TRIP_PASSWORD)
    assert.equal(json, sampleSnapshot, 'byte-for-byte: gzip and the header AAD must both be right')
})

await checkAsync('a wrong password is refused, and refused as a FeatherlineError', async () => {
    const file = await buildFeatherlineFile(sampleSnapshot, ROUND_TRIP_PASSWORD)
    await assert.rejects(
        () => decryptFeatherline(file, 'not the password'),
        (e) => e instanceof FeatherlineError,
    )
})

await checkAsync('tampering with the header fails the auth check', async () => {
    const file = await buildFeatherlineFile(sampleSnapshot, ROUND_TRIP_PASSWORD)
    // Flip the declared Argon2 time cost. The header is authenticated data, so this
    // must fail rather than derive a wrong key and decrypt to noise.
    file[19] = 4
    await assert.rejects(() => decryptFeatherline(file, ROUND_TRIP_PASSWORD))
})

await checkAsync('the snapshot maps to doses, labs and weight', async () => {
    const json = await decryptFeatherline(await buildFeatherlineFile(sampleSnapshot, ROUND_TRIP_PASSWORD), ROUND_TRIP_PASSWORD)
    const mapped = mapFeatherlineSnapshot(json)

    assert.equal(mapped.weight, 70.5)

    const byId = Object.fromEntries(mapped.events.map((e) => [e.id, e]))
    assert.equal(byId.d1.doseMG, 2, 'a whole 2 mg tablet')
    assert.equal(byId.d1.ester, 'EV')
    assert.equal(byId.d1.route, 'sublingual')
    assert.equal(byId.d2.doseMG, 1, 'a half tablet is half the strength')
    assert.equal(byId.d3.doseMG, 5, 'an imported injection stores its administered mg')
    assert.equal(byId.d3.ester, 'EN')
    assert.equal(byId.d5.doseMG, 12.5, 'float-reconstruction noise in the source is trimmed')
    assert.notEqual(byId.d5.doseMG, 12.499934062706513, 'and the raw value is not what reaches the timeline')
    assert.equal(Object.keys(byId).length, 4, 'the unsupported route is dropped')

    assert.equal(mapped.skipped.doses, 1)
    assert.ok(mapped.skipped.reasons.some((r) => r.includes('unsupported route')))

    const e2 = mapped.labResults.find((l) => l.id === 'p1')
    assert.equal(e2.concValue, 367.1)
    assert.equal(e2.unit, 'pmol/l')
    assert.equal(e2.prolactin, 210, 'monitoring values join the same draw')

    const alt = mapped.labResults.find((l) => l.id === 'p2')
    assert.equal(alt.monitoringOnly, true, 'a monitoring-only panel must not read as an E2 of zero')
    assert.equal(alt.alt, 22)
})

await checkAsync('epoch ms converts to hours since 1970', async () => {
    const json = await decryptFeatherline(await buildFeatherlineFile(sampleSnapshot, ROUND_TRIP_PASSWORD), ROUND_TRIP_PASSWORD)
    const mapped = mapFeatherlineSnapshot(json)
    // 1735689600000 ms = 2025-01-01T00:00:00Z = 482136 h
    assert.equal(mapped.events.find((e) => e.id === 'd1').timeH, 482136)
})

check('a non-Featherline file is refused before any KDF work', async () => {
    assert.equal(isFeatherlineBackup(new Uint8Array([0x7b, 0x22, 0x61])), false, 'a JSON file must not match')
})

check('another app\'s backup is refused by its package name', async () => {
    assert.throws(
        () => mapFeatherlineSnapshot(JSON.stringify({ app: { packageName: 'com.someone.else' } })),
        (e) => e instanceof FeatherlineError,
    )
})

// ── New compatibility regressions (Oyama + Featherline 2026) ─────────────────

check('Oyama BICA/RLX/LEUP/P4, sc route, and unsupported drugs (CUSTOM) are normalised/skipped safely', () => {
    const input = {
        format: 'oyama-hrt-complete-backup',
        formatVersion: 1,
        mode: 'transfem',
        modes: {
            transfem: {
                events: [
                    { id: '1', route: 'oral', ester: 'BICA', doseMG: 50, timeH: 499000 },
                    { id: '2', route: 'sc', ester: 'EV', doseMG: 4, timeH: 499010 },
                    { id: '3', route: 'oral', ester: 'P4', doseMG: 200, timeH: 499020 },
                    { id: '4', route: 'oral', ester: 'RLX', doseMG: 60, timeH: 499030 },
                    { id: '5', route: 'injection', ester: 'LEUP', doseMG: 3.75, timeH: 499040 },
                    { id: '6', route: 'oral', ester: 'CUSTOM', doseMG: 1, timeH: 499050 },
                ],
                doseTemplates: [
                    { id: 't1', name: 'Bica', route: 'oral', ester: 'BICA', doseMG: 50 },
                    { id: 't2', name: 'Ana', route: 'oral', ester: 'CUSTOM', doseMG: 1 },
                ],
            },
        },
    }
    const d = detectForeignFormat(JSON.stringify(input))
    assert.equal(d.source, 'oyama')
    const { payload, skipped } = convertForeignPayload(d.parsed, 'oyama')
    const evs = payload.modes.transfem.events
    assert.equal(evs.length, 5, 'CUSTOM must be skipped while P4/RLX/LEUP/BICA are preserved')
    assert.equal(evs[0].ester, 'BICAL', 'BICA maps to BICAL')
    assert.equal(evs[1].route, 'injection', 'sc maps to injection')
    assert.equal(evs[2].ester, 'P4', 'P4 is preserved as Kira Ester.P4')
    assert.equal(evs[3].ester, 'RALOX', 'RLX maps to RALOX')
    assert.equal(evs[4].ester, 'GNRH', 'LEUP maps to GNRH')
    assert.equal(payload.modes.transfem.doseTemplates.length, 1)
    assert.equal(payload.modes.transfem.doseTemplates[0].ester, 'BICAL')
    assert.equal(skipped.doses, 2)
    assert.ok(skipped.reasons.some((r) => r.includes('CUSTOM')))
})

check('Featherline plaintext JSON export (PlainExport.kt) is detected and mapped', () => {
    const plain = {
        snapshotVersion: 9,
        app: { packageName: 'com.mkx.hrttracker' },
        userProfile: { weightKg: 62 },
        medicines: [
            { uuid: 'g1', preparationType: 'GEL_CONTAINER', concentrationPercent: 0.06, medicationKey: 'ESTRADIOL_GEL' },
            { uuid: 'g2', preparationType: 'GEL_SACHET', concentrationPercent: 0.1, sachetWeightGrams: 1.0, medicationKey: 'ESTRADIOL_GEL' },
            { uuid: 'p1', preparationType: 'PATCH', patchReleaseRateMcgPerDay: 100, medicationKey: 'ESTRADIOL_PATCH' },
        ],
        medicationLogs: [
            { uuid: 'l1', medicineUuid: 'g1', applicationType: 'GEL', doseWeightGrams: 2.5, gelApplicationArea: 'SCROTAL', count: 1, appliedAtEpochMillis: 1735689600000 },
            { uuid: 'l2', medicineUuid: 'g2', applicationType: 'GEL', gelApplicationArea: 'INNER_THIGH', count: 1, appliedAtEpochMillis: 1735776000000 },
            { uuid: 'l3', medicineUuid: 'p1', applicationType: 'PATCH_ON', patchWearHours: 84, count: 1, appliedAtEpochMillis: 1735862400000 },
            { uuid: 'l4', medicineUuid: 'p1', applicationType: 'PATCH_ON', patchWearHours: 84, patchRemovedAtEpochMillis: 1735862400000 + 48 * 3600000, count: 1, appliedAtEpochMillis: 1735862400000 },
        ],
        bloodTestPanels: [
            {
                uuid: 'bp1',
                collectedAtInstantEpochMillis: 1735689600000,
                results: [
                    { builtinAnalyteKey: 'e2', value: 180, unitSnapshot: 'pg_ml' },
                    { builtinAnalyteKey: 't', value: 0.9, unitSnapshot: 'nmol_l' },
                    { builtinAnalyteKey: 'prl', value: 15, unitSnapshot: 'ng_ml' },
                ],
            },
        ],
    }
    const d = detectForeignFormat(JSON.stringify(plain))
    assert.equal(d.source, 'featherline')
    assert.equal(d.encrypted, false)
    const { payload } = convertForeignPayload(d.parsed, 'featherline')
    const byId = Object.fromEntries(payload.events.map((e) => [e.id, e]))
    assert.equal(byId.l1.doseMG, 1.5, '2.5 g of 0.06% gel = 1.5 mg E2, not 2.5 mg')
    assert.equal(byId.l1.extras.gelSite, 2, 'SCROTAL maps to gelSite 2')
    assert.equal(byId.l2.doseMG, 1, '1.0 g sachet of 0.1% gel = 1.0 mg E2')
    assert.equal(byId.l2.extras.gelSite, 1, 'INNER_THIGH maps to gelSite 1')
    assert.equal(byId.l3.doseMG, 0, 'release-rate patch keeps doseMG 0')
    assert.equal(byId.l3.extras.releaseRateUGPerDay, 100)
    assert.equal(byId.l3.extras.patchWearH, 84)
    assert.equal(byId.l4.extras.patchWearH, 48, 'actual patchRemovedAtEpochMillis supersedes scheduled patchWearHours')
    assert.equal(payload.labResults.length, 2, 'both E2 and T from one panel are preserved')
    assert.equal(payload.labResults[0].analyte, 'E2')
    assert.equal(payload.labResults[0].prolactin, 15)
    assert.equal(payload.labResults[1].analyte, 'T')
    assert.equal(payload.labResults[1].concValue, 0.9)
    assert.equal(payload.labResults[1].unit, 'nmol/l')
})

await checkAsync('Featherline v4 FLNBKUP keyring container decrypts via recovery key', async () => {
    const recoveryKey = 'ABCD-EFGH-JKLM-NPQR'
    const mk = crypto.getRandomValues(new Uint8Array(32))
    const salt = crypto.getRandomValues(new Uint8Array(16))
    const v3Nonce = crypto.getRandomValues(new Uint8Array(12))
    const v3Header = new Uint8Array(37 + 16 + 12)
    const v3Dv = new DataView(v3Header.buffer)
    let p = 0
    for (const ch of 'HRTBKP1') v3Header[p++] = ch.charCodeAt(0)
    v3Header[p++] = 3; v3Header[p++] = 2; v3Header[p++] = 1; v3Header[p++] = 0
    v3Dv.setUint32(p, 0); p += 4; v3Dv.setUint32(p, mk.length); p += 4
    v3Dv.setInt32(p, 2); p += 4; v3Dv.setInt32(p, 16384); p += 4; v3Dv.setInt32(p, 1); p += 4; v3Dv.setInt32(p, 32); p += 4
    v3Header[p++] = 16; v3Header[p++] = 12
    v3Header.set(salt, p); p += 16; v3Header.set(v3Nonce, p); p += 12
    const wrapKeyBytes = await argon2id({
        password: recoveryKey, salt, parallelism: 1, iterations: 2, memorySize: 16384, hashLength: 32, outputType: 'binary',
    })
    const wrapKey = await crypto.subtle.importKey('raw', wrapKeyBytes, { name: 'AES-GCM' }, false, ['encrypt'])
    const wrappedCt = new Uint8Array(await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: v3Nonce, additionalData: v3Header }, wrapKey, mk,
    ))
    const wrappedV3 = new Uint8Array(v3Header.length + wrappedCt.length)
    wrappedV3.set(v3Header, 0); wrappedV3.set(wrappedCt, v3Header.length)
    const wrappedB64 = Buffer.from(wrappedV3).toString('base64')

    const keyringBytes = enc.encode(JSON.stringify({
        version: 1,
        slots: [{ type: 'recovery', id: 'slot-1', createdAt: 1735689600000, wrapped: wrappedB64 }],
    }))
    const raw = enc.encode(sampleSnapshot)
    const compressed = new Uint8Array(await new Response(
        new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip')),
    ).arrayBuffer())
    const v4Nonce = crypto.getRandomValues(new Uint8Array(12))
    const v4Header = new Uint8Array(53 + keyringBytes.length)
    const v4Dv = new DataView(v4Header.buffer)
    p = 0
    for (const ch of 'FLNBKUP') v4Header[p++] = ch.charCodeAt(0)
    v4Header[p++] = 4; v4Header[p++] = 0; v4Header[p++] = 1; v4Header[p++] = 1
    v4Dv.setUint32(p, 0); p += 4; v4Dv.setUint32(p, raw.length); p += 4
    p += 16
    v4Header[p++] = 0; v4Header[p++] = 12
    v4Header.set(v4Nonce, p); p += 12
    v4Dv.setInt32(p, keyringBytes.length); p += 4
    v4Header.set(keyringBytes, p)
    const mkKey = await crypto.subtle.importKey('raw', mk, { name: 'AES-GCM' }, false, ['encrypt'])
    const v4Ct = new Uint8Array(await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: v4Nonce, additionalData: v4Header }, mkKey, compressed,
    ))
    const v4File = new Uint8Array(v4Header.length + v4Ct.length)
    v4File.set(v4Header, 0); v4File.set(v4Ct, v4Header.length)

    const det = detectForeignFormat(v4File)
    assert.equal(det.source, 'featherline')
    assert.equal(det.encrypted, true)
    const decrypted = await decryptFeatherline(v4File, recoveryKey)
    assert.equal(decrypted, sampleSnapshot)
})

check('Featherline esterFor rejects Ethinyl Estradiol and free-text (EU)/(EN) false positives, and doseMgFor avoids 1e-6 phantoms', () => {
    const snap = {
        snapshotVersion: 9,
        app: { packageName: 'com.mkx.hrttracker' },
        medicines: [
            { uuid: 'ee', preparationType: 'PILL', strengthMgPerTablet: 0.035, customMedicationName: 'Ethinyl Estradiol' },
            { uuid: 'ana', preparationType: 'PILL', strengthMgPerTablet: 1, customMedicationName: 'Anastrozole (EU)' },
            { uuid: 'cpa_diane', preparationType: 'PILL', strengthMgPerTablet: 2, medicationKey: 'CYPROTERONE_ACETATE', customMedicationName: 'Diane-35 (Ethinyl Estradiol)' },
            { uuid: 'sachet0', preparationType: 'GEL_SACHET', concentrationPercent: 0.1, sachetWeightGrams: 1.0, medicationKey: 'ESTRADIOL_GEL' },
            { uuid: 'vial0', preparationType: 'VIAL', strengthMgPerVial: 0, medicationKey: 'ESTRADIOL_VALERATE' },
        ],
        medicationLogs: [
            { uuid: 'bad1', medicineUuid: 'ee', applicationType: 'ORAL', count: 1, appliedAtEpochMillis: 1735689600000 },
            { uuid: 'bad2', medicineUuid: 'ana', applicationType: 'ORAL', count: 1, appliedAtEpochMillis: 1735689600000 },
            { uuid: 'ok_cpa', medicineUuid: 'cpa_diane', applicationType: 'ORAL', count: 1, appliedAtEpochMillis: 1735689600000 },
            { uuid: 'ok_sachet', medicineUuid: 'sachet0', applicationType: 'GEL', doseWeightGrams: 0, count: 1, appliedAtEpochMillis: 1735689600000 },
            { uuid: 'bad_zero', medicineUuid: 'vial0', applicationType: 'INJECTION', count: 1, appliedAtEpochMillis: 1735689600000 },
        ],
        bloodTestPanels: [],
    }
    const mapped = mapFeatherlineSnapshot(snap)
    const byId = Object.fromEntries(mapped.events.map((e) => [e.id, e]))
    assert.equal(byId.bad1, undefined, 'Ethinyl Estradiol must never map to bioidentical E2')
    assert.equal(byId.bad2, undefined, 'Anastrozole (EU) must never match EU ester')
    assert.equal(byId.ok_cpa.ester, 'CPA', 'authoritative medicationKey wins over customMedicationName')
    assert.equal(byId.ok_sachet.doseMG, 1, 'doseWeightGrams: 0 falls back to sachetWeightGrams')
    assert.equal(byId.bad_zero, undefined, 'zero strengthMgPerVial must be skipped, not clamped to 1e-6')
    assert.equal(mapped.skipped.doses, 3)
})

check('Oyama mirrored root arrays do not double-count skipped doses and prototype keys are safe', () => {
    const input = {
        format: 'oyama-hrt-complete-backup',
        mode: 'transfem',
        events: [{ id: '1', route: 'oral', ester: 'CUSTOM', doseMG: 1, timeH: 499000 }],
        modes: {
            transfem: {
                events: [
                    { id: '1', route: 'oral', ester: 'CUSTOM', doseMG: 1, timeH: 499000 },
                    { id: '2', route: 'oral', ester: 'toString', doseMG: 1, timeH: 499010 },
                ],
            },
        },
    }
    assert.equal(detectForeignFormat(JSON.stringify(input)).source, 'oyama')
    const { payload, skipped } = convertForeignPayload(input, 'oyama')
    assert.equal(payload.modes.transfem.events.length, 0)
    assert.equal(skipped.doses, 2, 'mirrored root event is not double-counted')
})

check('Oyama nasal & pellet routes are preserved, unknown routes are skipped with visible reasons', () => {
    const input = {
        format: 'oyama-hrt-complete-backup',
        mode: 'transfem',
        modes: {
            transfem: {
                events: [
                    { id: '1', route: 'nasal', ester: 'E2', doseMG: 0.3, timeH: 499000 },
                    { id: '2', route: 'pellet', ester: 'E2', doseMG: 50, timeH: 499010 },
                    { id: '3', route: 'sc', ester: 'EV', doseMG: 4, timeH: 499020 },
                    { id: '4', route: 'unknown_route', ester: 'E2', doseMG: 2, timeH: 499030 },
                ],
            },
        },
    }
    const { payload, skipped } = convertForeignPayload(input, 'oyama')
    assert.equal(payload.modes.transfem.events.length, 3)
    assert.equal(payload.modes.transfem.events[0].route, 'nasal')
    assert.equal(payload.modes.transfem.events[1].route, 'pellet')
    assert.equal(payload.modes.transfem.events[2].route, 'injection')
    assert.equal(skipped.doses, 1)
    assert.ok(skipped.reasons.includes('unsupported route "unknown_route"'))
})

console.log(`\n${pass} checks passed${process.exitCode ? ' (with failures)' : ''}`)
