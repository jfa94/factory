import {describe, it, expect} from 'vitest'
import {exec, execOrThrow, ExecError} from './exec.js'

// Uses `node` itself as the subject — a guaranteed-present binary, so no
// external CLI dependency in the test.
const NODE = process.execPath

describe('exec', () => {
    it('captures stdout and a zero exit code', async () => {
        const r = await exec(NODE, ['-e', "process.stdout.write('hello')"])
        expect(r.stdout).toBe('hello')
        expect(r.code).toBe(0)
        expect(r.signal).toBeNull()
    })

    it('captures stderr and a non-zero exit WITHOUT throwing', async () => {
        const r = await exec(NODE, ['-e', "process.stderr.write('boom');process.exit(3)"])
        expect(r.stderr).toBe('boom')
        expect(r.code).toBe(3)
    })

    it('does not run through a shell by default (argv is literal)', async () => {
        // If a shell interpreted this, `;` would split it. With shell:false the
        // whole string is one literal argv element echoed verbatim.
        const r = await exec(NODE, ['-e', 'process.stdout.write(process.argv[1])', 'a;b c'])
        expect(r.stdout).toBe('a;b c')
    })

    it('passes stdin via input', async () => {
        const r = await exec(
            NODE,
            ['-e', "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>process.stdout.write(d))"],
            {input: 'piped-in'}
        )
        expect(r.stdout).toBe('piped-in')
    })

    it('rejects with ENOENT for a missing binary', async () => {
        await expect(exec('this-binary-does-not-exist-xyz', [])).rejects.toThrow()
    })

    it('merges env overrides over process.env', async () => {
        const r = await exec(NODE, ['-e', "process.stdout.write(process.env.FACTORY_TEST_VAR||'')"], {
            env: {FACTORY_TEST_VAR: 'set-by-test'},
        })
        expect(r.stdout).toBe('set-by-test')
    })

    it("envMode:'replace' uses ONLY the passed env — no ambient process.env leaks through (Decision 39 W5 scrub)", async () => {
        const r = await exec(NODE, ['-e', 'process.stdout.write(String(process.env.PATH))'], {
            env: {FACTORY_TEST_VAR: 'set-by-test'},
            envMode: 'replace',
        })
        // PATH is near-universally present in the parent's process.env; under a plain
        // merge it would leak through unasked. Replace mode must NOT admit it — the
        // child sees exactly the passed env, nothing ambient.
        expect(r.stdout).toBe('undefined')
    })

    it("envMode:'replace' still honors an explicitly-passed var", async () => {
        const r = await exec(NODE, ['-e', "process.stdout.write(process.env.FACTORY_TEST_VAR||'')"], {
            env: {FACTORY_TEST_VAR: 'set-by-test'},
            envMode: 'replace',
        })
        expect(r.stdout).toBe('set-by-test')
    })

    it('clips each stream at maxBuffer and flags truncation, including later chunks', async () => {
        const script =
            "process.stdout.write('a'.repeat(6));process.stderr.write('b'.repeat(6));" +
            "setTimeout(()=>{process.stdout.write('c'.repeat(6));process.stderr.write('d'.repeat(6));" +
            "setTimeout(()=>{process.stdout.write('e');process.stderr.write('f')},50)},50)"
        const r = await exec(NODE, ['-e', script], {maxBuffer: 8})
        expect(r.stdout).toBe('aaaaaacc')
        expect(r.stderr).toBe('bbbbbbdd')
        expect(r.truncated).toBe(true)
    })

    it('tolerates a child that exits without reading piped stdin', async () => {
        const r = await exec(NODE, ['-e', 'process.exit(0)'], {input: 'x'.repeat(1 << 20)})
        expect(r.code).toBe(0)
    })
})

describe('exec stdin and timeouts', () => {
    it('closes stdin when no input is given, so a reader gets EOF', async () => {
        const r = await exec(
            NODE,
            ['-e', "process.stdin.on('data',()=>{}).on('end',()=>process.stdout.write('eof'))"],
            {
                timeoutMs: 10_000,
            }
        )
        expect(r.stdout).toBe('eof')
        expect(r.timedOut).toBeUndefined()
    })

    it.skipIf(process.platform === 'win32')(
        'kills the whole process group on timeout, grandchild included',
        async () => {
            const r = await exec('sh', ['-c', 'sleep 30 & echo $!; wait'], {timeoutMs: 300})
            expect(r.timedOut).toBe(true)
            const grandchild = Number(r.stdout.trim())
            expect(Number.isInteger(grandchild) && grandchild > 0).toBe(true)
            expect(() => process.kill(grandchild, 0)).toThrow()
        }
    )

    it('appends a timed-out line naming the command to stderr', async () => {
        const r = await exec(NODE, ['-e', "process.stderr.write('partial');setTimeout(()=>{},30000)"], {timeoutMs: 200})
        expect(r.timedOut).toBe(true)
        expect(r.code).toBeNull()
        expect(r.stderr).toBe(`partial\n${NODE} timed out after 0.2 s\n`)
    })

    it('leaves no timer behind: a script awaiting exec with a long timeout exits promptly', async () => {
        const script =
            `import {exec} from ${JSON.stringify(new URL('./exec.ts', import.meta.url).pathname)};` +
            `await exec(process.execPath, ['-e', ''], {timeoutMs: 600000});`
        const started = Date.now()
        const r = await exec(NODE, ['--experimental-strip-types', '--input-type=module', '-e', script], {
            timeoutMs: 20_000,
        })
        expect(r.timedOut).toBeUndefined()
        expect(r.code).toBe(0)
        expect(Date.now() - started).toBeLessThan(15_000)
    })
})

describe('execOrThrow', () => {
    it('resolves on success', async () => {
        const r = await execOrThrow(NODE, ['-e', "process.stdout.write('ok')"])
        expect(r.stdout).toBe('ok')
    })
    it('throws ExecError carrying the result on non-zero exit', async () => {
        try {
            await execOrThrow(NODE, ['-e', 'process.exit(7)'])
            throw new Error('should have thrown')
        } catch (e) {
            expect(e).toBeInstanceOf(ExecError)
            expect((e as ExecError).result.code).toBe(7)
        }
    })
})
