import {describe, it, expect} from 'vitest'
import {nowIso, nowEpoch} from './time.js'

describe('time helpers', () => {
    it('nowIso is a Z-suffixed ISO-8601 string', () => {
        expect(nowIso()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+|)Z$/)
    })

    it('nowEpoch is within a second of Date.now/1000', () => {
        const a = nowEpoch()
        const b = Math.floor(Date.now() / 1000)
        expect(Math.abs(a - b)).toBeLessThanOrEqual(1)
    })
})
