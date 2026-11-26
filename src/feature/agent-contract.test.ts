/**
 * Agent and skill markdown is executable policy: dispatched agents read a brief and return the
 * identity-free result (`AgentResultSchema` in ./schema.ts); nothing from retired contracts.
 * Canary #4 observation 3: contradictory legacy contracts produced non-conforming JSON.
 */
import {readFileSync, readdirSync} from 'node:fs'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {describe, expect, it} from 'vitest'

const repoRoot = resolve(fileURLToPath(import.meta.url), '../../..')
const read = (rel: string): string => readFileSync(resolve(repoRoot, rel), 'utf8')

const SURFACES = [
    'skills/review-protocol/SKILL.md',
    'skills/database-design-review/SKILL.md',
    'agents/finding-verifier.md',
    'agents/implementer.md',
    'agents/test-writer.md',
    'agents/scribe.md',
    'agents/e2e-author.md',
    'agents/quality-reviewer.md',
    'agents/implementation-reviewer.md',
    'agents/silent-failure-hunter.md',
    'agents/systemic-failure-reviewer.md',
    'agents/database-design-reviewer.md',
    'agents/spec-reviewer.md',
    'agents/acceptance-evaluator.md',
]

const DISPATCHED = [
    'test-writer',
    'implementer',
    'scribe',
    'e2e-author',
    'spec-generator',
    'spec-reviewer',
    'finding-verifier',
    'acceptance-evaluator',
    'quality-reviewer',
    'implementation-reviewer',
    'silent-failure-hunter',
    'systemic-failure-reviewer',
    'database-design-reviewer',
]

const BANNED = [
    'STATUS:',
    'attempt_id',
    'head_sha',
    'spec_digest',
    'manifest',
    '--results',
    'origin/staging',
    '3-file',
    'prior_reviews',
]

const LEGACY = [
    'STATUS:',
    '--results',
    'holdout',
    'task branch',
    'dropped_by_cap',
    '"holds"',
    'blocking: true',
    'blocking: false',
    'status: "approve"',
    'verdict: "approve"',
    'severity: warning',
    'severity: info',
    'severity: error',
    '"description"',
]

const PATTERN_SENTENCE =
    'When a finding is one instance of a pattern, file every instance in the reviewed range in the same round; within at most 10 claims per reviewer prefer full pattern coverage over weaker unrelated findings.'

describe('v2 agent result contract', () => {
    it.each(SURFACES)('%s carries no v1 contract vocabulary', (rel) => {
        const text = read(rel)
        for (const token of LEGACY) {
            expect(text, `${rel} still mentions ${token}`).not.toContain(token)
        }
    })

    it('every dispatchable role has an agent with a Factory dispatch section', () => {
        for (const role of DISPATCHED) {
            expect(read(`agents/${role}.md`), role).toContain('## Factory dispatch')
        }
    })

    it('every dispatched agent can Write and writes its result to the file its brief names', () => {
        for (const role of DISPATCHED) {
            const text = read(`agents/${role}.md`)
            const frontMatter = text.split('\n---')[0] ?? ''
            const listsWrite =
                /^tools:.*\bWrite\b/m.test(frontMatter) ||
                (/^tools:\s*$/m.test(frontMatter) && /^ {4}- Write$/m.test(frontMatter))
            expect(listsWrite, role).toBe(true)
            const dispatch = text.replace(/\s+/g, ' ')
            expect(dispatch, role).toMatch(
                /write the JSON result (it specifies to the result file it names|there) with the Write tool/i
            )
        }
        for (const role of DISPATCHED.filter((r) => !r.startsWith('spec-'))) {
            expect(read(`agents/${role}.md`).replace(/\s+/g, ' '), role).toContain(
                'then reply with only `wrote <path>`'
            )
        }
    })

    it('scribe is the docs stage only: in-place edits, docs/ only, no-op without docs', () => {
        const text = read('agents/scribe.md').replace(/\s+/g, ' ')
        expect(text).toContain('Never move, rename, split, merge or delete a doc')
        expect(text).toContain('Write only under `docs/`, never under `docs/design/`. Never bump a version.')
        expect(text).toContain('If `docs/` is missing or holds no pages, make no commit')
        expect(text).not.toMatch(/Version Bump|last-documented|Consolidating existing docs/)
    })

    it('every skill an agent names in its front matter exists', () => {
        for (const file of readdirSync(resolve(repoRoot, 'agents')).filter((f) => f.endsWith('.md'))) {
            const front = /^---\n([\s\S]*?)\n---/.exec(read(`agents/${file}`))?.[1] ?? ''
            const lines = front.split('\n')
            const start = lines.indexOf('skills:')
            const names: string[] = []
            for (const line of start < 0 ? [] : lines.slice(start + 1)) {
                if (!line.startsWith('    - ')) {
                    break
                }
                names.push(line.slice(6).trim())
            }
            for (const name of names) {
                expect(() => read(`skills/${name}/SKILL.md`), `${file} names skill ${name}`).not.toThrow()
            }
        }
    })

    it('dispatched agents and runner skills carry no identity or retired vocabulary', () => {
        const surfaces = [
            ...DISPATCHED.map((role) => `agents/${role}.md`),
            'skills/pipeline-runner/SKILL.md',
            'skills/review-protocol/SKILL.md',
        ]
        for (const rel of surfaces) {
            for (const token of BANNED) {
                expect(read(rel), `${rel} still mentions ${token}`).not.toContain(token)
            }
        }
    })

    it('no agent or skill carries the letter-versus-spirit slogan', () => {
        const files = readdirSync(resolve(repoRoot, 'agents'))
            .map((name) => `agents/${name}`)
            .concat(
                readdirSync(resolve(repoRoot, 'skills'), {recursive: true, encoding: 'utf8'})
                    .filter((name) => name.endsWith('.md'))
                    .map((name) => `skills/${name}`)
            )
        for (const rel of files) {
            const text = read(rel).toLowerCase()
            expect(text, rel).not.toContain('violates the spirit')
            expect(text, rel).not.toContain('violating the letter')
        }
    })

    it('review-protocol defines the claims result, the pattern-coverage rule and whole-review rejection', () => {
        const skill = read('skills/review-protocol/SKILL.md').replace(/\s+/g, ' ')
        expect(skill).toContain('"severity": "important | critical"')
        expect(skill).toContain(PATTERN_SENTENCE)
        expect(skill).toContain('rejects the WHOLE review')
        expect(skill).toContain('RawReview')
        expect(skill).toContain('Refuted claims')
    })

    it('finding-verifier returns confirmations for a batch and blocks instead of emitting nothing', () => {
        const text = read('agents/finding-verifier.md')
        expect(text).toContain('confirmations')
        expect(text).toContain('"confirmed": false')
        expect(text).toContain('CONFIRM_BATCH')
        expect(text).toContain('up to two')
        expect(text).toContain('`status: "blocked"`')
    })

    it('producers document already-satisfied and the escalation statuses', () => {
        for (const rel of ['agents/implementer.md', 'agents/test-writer.md']) {
            const text = read(rel)
            expect(text, rel).toContain('already-satisfied')
            expect(text, rel).toContain('needs-context')
            expect(text, rel).toContain('spec-defect')
        }
        expect(read('agents/test-writer.md')).toContain('tests-only commit')
        expect(read('agents/implementer.md')).toContain('task checkpoint')
    })

    it('test-writer may prove RED by importing a declared new module, never a stub (decision 2)', () => {
        const text = read('agents/test-writer.md')
        expect(text).toContain('import the declared module the way the\n   repository imports its neighbours')
        expect(text).toContain('and never create a stub')
        expect(text).not.toContain('a stub commit parks the run')
    })

    it('implementer strengthens a cited test in a tagged test-only commit (decision 6)', () => {
        const text = read('agents/implementer.md')
        expect(text).toContain('When repair feedback cites a test file (marked "strengthen this test")')
        expect(text).toContain('test-only commit')
        expect(text).toContain('Never remove, skip or loosen an assertion')
    })

    it('e2e-author blocks a feature with no user-facing surface (C8)', () => {
        const text = read('agents/e2e-author.md')
        expect(text.replace(/\s+/g, ' ')).toContain(
            'return `blocked` with the message "--e2e requested but the feature has no user-facing surface; rerun without --e2e"'
        )
        expect(text).not.toContain('no-UI verdict')
    })

    it('every panel reviewer returns claims per the review-protocol skill', () => {
        for (const role of [
            'quality-reviewer',
            'implementation-reviewer',
            'silent-failure-hunter',
            'systemic-failure-reviewer',
            'database-design-reviewer',
        ]) {
            const text = read(`agents/${role}.md`)
            expect(text, role).toContain('claims')
            expect(text, role).toContain('review-protocol')
        }
    })

    it('spec-reviewer distinguishes the engine spec-review attempt from generation review', () => {
        const text = read('agents/spec-reviewer.md')
        expect(text).toContain('Output contract — spec-review attempt')
        expect(text).toContain('feasible and preserves the requirements')
        expect(text).toContain('ReviewVerdict')
    })

    it('reviewers carry the ported dotfiles rules and no soft per-agent cap', () => {
        const flat = (rel: string): string => read(rel).replace(/\s+/g, ' ')
        const spec = flat('agents/spec-reviewer.md')
        expect(spec).toContain('a blanket tier across all tasks is NOT a judgment')
        expect(spec).toContain("unless the spec's Out of Scope explicitly justifies it")
        const hunter = flat('agents/silent-failure-hunter.md')
        expect(hunter).toContain('Mock/fake implementations belong only in tests')
        expect(hunter).toContain('Catch blocks must be specific')
        expect(hunter).toContain('CLAUDE.md')
        expect(flat('agents/quality-reviewer.md')).toContain('drop anything below 5 on either axis')
        expect(flat('agents/systemic-failure-reviewer.md')).not.toContain('Prefer ≤3 claims')
    })
})
