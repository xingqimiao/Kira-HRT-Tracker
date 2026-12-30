/**
 * Runnable check for the dose-day boundary: a dose whose local wall clock falls
 * before the cutoff belongs to the previous calendar day, everything at or after
 * it keeps its own. `node scripts/check-dose-day.mjs` — type stripping, so no
 * build step and no test runner.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

const {
    DOSE_DAY_DEFAULT_CUTOFF_MINUTES,
    normalizeDoseDayCutoff,
    doseDayKeyIn,
    isDoseDayNextCalendarDay,
    dayKeyToDate,
    calendarDateIn,
    wallClockIn,
} = await import('../shared/timezone.ts')

const SHANGHAI = 'Asia/Shanghai' // UTC+8, no DST
const NEW_YORK = 'America/New_York' // DST, for the transition cases

/** An instant from a local wall-clock reading; the offset in `spec` fixes the zone. */
const at = (spec) => new Date(spec).getTime()

let checks = 0
const check = (label, fn) => { fn(); checks++; console.log(`  ok  ${label}`) }

console.log('normalizeDoseDayCutoff')
check('absent setting falls back to the 04:00 default', () => {
    assert.equal(normalizeDoseDayCutoff(undefined), DOSE_DAY_DEFAULT_CUTOFF_MINUTES)
    assert.equal(normalizeDoseDayCutoff(null), DOSE_DAY_DEFAULT_CUTOFF_MINUTES)
    assert.equal(normalizeDoseDayCutoff(''), DOSE_DAY_DEFAULT_CUTOFF_MINUTES)
})
check('a stored value round-trips as a number', () => {
    assert.equal(normalizeDoseDayCutoff('150'), 150)
    assert.equal(normalizeDoseDayCutoff(0), 0)
})
check('an unreadable value falls back rather than shifting everyone', () => {
    assert.equal(normalizeDoseDayCutoff('off'), DOSE_DAY_DEFAULT_CUTOFF_MINUTES)
    assert.equal(normalizeDoseDayCutoff(NaN), DOSE_DAY_DEFAULT_CUTOFF_MINUTES)
})
check('out-of-range values clamp instead of wrapping the day', () => {
    assert.equal(normalizeDoseDayCutoff('99999'), 24 * 60 - 1)
    assert.equal(normalizeDoseDayCutoff('-30'), 0)
})

console.log('doseDayKeyIn — 04:00 cutoff, Asia/Shanghai')
const CUTOFF = 4 * 60
check('01:15 is filed under the day before', () => {
    assert.equal(doseDayKeyIn(SHANGHAI, at('2026-01-30T01:15:00+08:00'), CUTOFF), '2026-01-29')
    assert.equal(isDoseDayNextCalendarDay(SHANGHAI, at('2026-01-30T01:15:00+08:00'), CUTOFF), true)
})
check('the cutoff minute itself belongs to the new day', () => {
    assert.equal(doseDayKeyIn(SHANGHAI, at('2026-01-30T04:00:00+08:00'), CUTOFF), '2026-01-30')
    assert.equal(isDoseDayNextCalendarDay(SHANGHAI, at('2026-01-30T04:00:00+08:00'), CUTOFF), false)
})
check('the minute before the cutoff belongs to the old day', () => {
    assert.equal(doseDayKeyIn(SHANGHAI, at('2026-01-30T03:59:00+08:00'), CUTOFF), '2026-01-29')
})
check('an evening dose keeps its own day', () => {
    assert.equal(doseDayKeyIn(SHANGHAI, at('2026-01-30T22:30:00+08:00'), CUTOFF), '2026-01-30')
    assert.equal(isDoseDayNextCalendarDay(SHANGHAI, at('2026-01-30T22:30:00+08:00'), CUTOFF), false)
})

console.log('doseDayKeyIn — boundaries')
check('a month rollover steps back across the month', () => {
    assert.equal(doseDayKeyIn(SHANGHAI, at('2026-03-01T02:00:00+08:00'), CUTOFF), '2026-02-28')
})
check('a year rollover steps back across the year', () => {
    assert.equal(doseDayKeyIn(SHANGHAI, at('2026-01-01T02:00:00+08:00'), CUTOFF), '2025-12-31')
})
check('a leap day steps back correctly', () => {
    assert.equal(doseDayKeyIn(SHANGHAI, at('2028-03-01T02:00:00+08:00'), CUTOFF), '2028-02-29')
})

console.log('doseDayKeyIn — cutoff off')
check('a zero cutoff shifts nothing and marks nothing', () => {
    assert.equal(doseDayKeyIn(SHANGHAI, at('2026-01-30T01:15:00+08:00'), 0), '2026-01-30')
    assert.equal(isDoseDayNextCalendarDay(SHANGHAI, at('2026-01-30T01:15:00+08:00'), 0), false)
})

console.log('doseDayKeyIn — a zone that observes DST')
check('the spring-forward gap still files under the day before', () => {
    // 02:30 does not exist on 2026-03-08 in New York; the instant below is 03:30 EDT.
    const instant = new Date('2026-03-08T03:30:00-04:00').getTime()
    assert.equal(doseDayKeyIn(NEW_YORK, instant, CUTOFF), '2026-03-07')
    assert.equal(isDoseDayNextCalendarDay(NEW_YORK, instant, CUTOFF), true)
})
check('a dose after the cutoff on the same day keeps its own day', () => {
    const instant = new Date('2026-03-08T09:00:00-04:00').getTime()
    assert.equal(doseDayKeyIn(NEW_YORK, instant, CUTOFF), '2026-03-08')
})

console.log('dayKeyToDate')
check('the heading instant reads back as the day it labels', () => {
    // Whatever zone the record was filed under, its heading reads back as that day.
    for (const zone of [SHANGHAI, NEW_YORK]) {
        const heading = dayKeyToDate('2026-01-30', zone)
        assert.ok(heading, zone + ' should resolve')
        assert.equal(calendarDateIn(zone, heading.getTime()), '2026-01-30')
        const wall = wallClockIn(zone, heading.getTime())
        assert.equal(wall.hour, 12, zone + ' anchors at noon')
    }
})
check('a dose filed under the day before still headings that day', () => {
    // A record filed under the 29th has to be headed the 29th.
    const instant = at('2026-01-30T01:15:00+08:00')
    const key = doseDayKeyIn(SHANGHAI, instant, CUTOFF)
    assert.equal(key, '2026-01-29')
    assert.equal(calendarDateIn(SHANGHAI, dayKeyToDate(key, SHANGHAI).getTime()), key)
})
check('a key that is not a real day resolves to nothing', () => {
    assert.equal(dayKeyToDate('invalid-date', SHANGHAI), null)
    assert.equal(dayKeyToDate('2026-2-30', SHANGHAI), null)
    assert.equal(dayKeyToDate('2026-02-30', SHANGHAI), null)
})
check('the heading does not depend on the machine it is read on', () => {
    // The regression this replaces: a bare `YYYY-MM-DDT12:00:00` parsed in the
    // reader's own zone, heading the same key to a different instant per machine.
    const moduleUrl = new URL('../shared/timezone.ts', import.meta.url).href
    const probe = [
        "const { dayKeyToDate } = await import(process.argv[1]);",
        "process.stdout.write(Intl.DateTimeFormat().resolvedOptions().timeZone",
        "    + '|' + dayKeyToDate('2026-01-30', 'Asia/Shanghai').toISOString());",
    ].join(' ')
    const under = (tz) => {
        const [resolved, instant] = execFileSync(
            process.execPath, ['--input-type=module', '-e', probe, moduleUrl],
            { env: { ...process.env, TZ: tz }, encoding: 'utf8' },
        ).trim().split('|')
        // Without this the loop could pass on a runtime that ignored TZ.
        assert.equal(resolved, tz, tz + ' did not take effect in this runtime')
        return instant
    }
    const fromShanghai = under('Asia/Shanghai')
    assert.equal(fromShanghai, '2026-01-30T04:00:00.000Z')
    for (const tz of ['America/New_York', 'UTC']) {
        assert.equal(under(tz), fromShanghai, tz + ' should head the same instant')
    }
})

console.log(`\n${checks} checks passed`)
