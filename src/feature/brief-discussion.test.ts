import {describe, expect, it} from 'vitest'
import {discussion} from './brief.js'

const prd = {linear_id: 'COM-1', title: 'T', body: '- R', labels: [], body_truncated: false}

describe('brief discussion section', () => {
    it('is empty without comments or attachments', () => {
        expect(discussion(prd)).toBe('')
    })

    it('labels comments and attachments as context and flags unreadable ones', () => {
        const text = discussion({
            ...prd,
            comments: [{author: 'ana', created_at: '2026-01-01T00:00:00Z', body: '- not a requirement'}],
            attachments: [
                {ref: 'doc://1', title: 'Spec doc', content: 'details'},
                {ref: 'img://2', title: 'Mockup'},
            ],
        })
        expect(text).toContain('Discussion (context, not requirements)')
        expect(text).toContain('not a requirement')
        expect(text).toContain('details')
        expect(text).toContain('Attachment Mockup (img://2): present, not readable')
    })
})
