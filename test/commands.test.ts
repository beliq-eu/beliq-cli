import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { BeliqApiError, type LostElement, type LostElementsTruncated, type ValidationResult } from '@beliq/sdk'
import { CONVERT_PDF_LINE } from '@beliq/sdk/helpers'
import type { BeliqClient } from '../src/deps.js'
import { parseArgs } from '../src/args.js'
import { UsageError } from '../src/errors.js'
import { runValidate } from '../src/commands/validate.js'
import { runMe } from '../src/commands/me.js'
import { runParse } from '../src/commands/parse.js'
import { runGenerate } from '../src/commands/generate.js'
import { runConvert } from '../src/commands/convert.js'
import { nodeIO, type IO } from '../src/io.js'
import { recordingIO } from './helpers.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixture = (name: string): unknown => JSON.parse(readFileSync(path.join(here, 'fixtures', name), 'utf8'))

interface Call {
  method: string
  args: unknown[]
}

/**
 * The object a recorded call passed at `index`. It throws when there is none, so
 * an assertion on one of its fields cannot pass on a call that never got the object.
 */
function arg(call: Call | undefined, index: number): Record<string, unknown> {
  const value = call?.args[index]
  if (typeof value !== 'object' || value === null) {
    throw new Error(`no object at argument ${index} of ${call?.method ?? 'a missing call'}`)
  }
  return value as Record<string, unknown>
}

/**
 * A fake client that records calls and returns supplied results. The real Beliq
 * satisfies BeliqClient, so these tests drive the real command mapping, output
 * shaping, and exit-code logic; only the network is doubled.
 */
function fakeClient(over: Partial<Record<string, unknown>> = {}): { client: BeliqClient; calls: Call[] } {
  const calls: Call[] = []
  const rec =
    (method: string, value: () => unknown) =>
    async (...args: unknown[]) => {
      calls.push({ method, args })
      return value()
    }
  const client = {
    validate: rec('validate', () => over.validate ?? fixture('validate-invalid.json')),
    me: rec('me', () => over.me ?? fixture('account.json')),
    parse: rec(
      'parse',
      () =>
        over.parse ?? {
          format: 'cii',
          profileDetected: 'xrechnung',
          invoice: { number: 'INV-1', currencyCode: 'EUR', lines: [{}], totalGrossAmount: 1190 },
        },
    ),
    generate: rec(
      'generate',
      () =>
        over.generate ?? {
          contentType: 'application/xml',
          bytes: new TextEncoder().encode('<Invoice>generated</Invoice>'),
          meta: { schematronVersion: '1.2.3' },
        },
    ),
    convert: rec(
      'convert',
      () =>
        over.convert ?? {
          contentType: 'application/xml',
          bytes: new TextEncoder().encode('<Invoice>converted</Invoice>'),
          meta: { sourceFormat: 'cii', targetFormat: 'ubl', lostElementsCount: 0 },
        },
    ),
  } as unknown as BeliqClient
  return { client, calls }
}

describe('validate command', () => {
  it('prints the human verdict and returns exit 1 for an invalid document', async () => {
    const { client } = fakeClient()
    const { io, out } = recordingIO('<x/>')
    const code = await runValidate(parseArgs(['validate', 'x.xml']), { client }, io)
    expect(code).toBe(1)
    expect(out()).toContain('INVALID  cii (profile xrechnung)')
    expect(out()).toContain('BR-DE-15')
  })

  it('emits raw JSON on --json and nothing else on stdout', async () => {
    const { client } = fakeClient()
    const { io, out } = recordingIO('<x/>')
    const code = await runValidate(parseArgs(['validate', 'x.xml', '--json']), { client }, io)
    expect(code).toBe(1)
    const parsed = JSON.parse(out())
    expect(parsed.valid).toBe(false)
    expect(parsed.errors[0].ruleId).toBe('BR-DE-15')
  })

  it('returns exit 0 for a valid document', async () => {
    const { client } = fakeClient({ validate: fixture('validate-valid.json') })
    const { io } = recordingIO('<x/>')
    expect(await runValidate(parseArgs(['validate', 'x.xml']), { client }, io)).toBe(0)
  })

  it('fails a valid-with-warnings document under --fail-on warning', async () => {
    const { client } = fakeClient({ validate: fixture('validate-valid.json') })
    const { io } = recordingIO('<x/>')
    const code = await runValidate(parseArgs(['validate', 'x.xml', '--fail-on', 'warning']), { client }, io)
    expect(code).toBe(1)
  })

  it('maps --format through to the SDK call', async () => {
    const { client, calls } = fakeClient()
    const { io } = recordingIO('<x/>')
    await runValidate(parseArgs(['validate', 'x.xml', '--format', 'cii']), { client }, io)
    expect(calls[0].method).toBe('validate')
    expect(arg(calls[0], 1).format).toBe('cii')
  })

  it('rejects an out-of-range --format before calling the API', async () => {
    const { client, calls } = fakeClient()
    const { io } = recordingIO('<x/>')
    await expect(runValidate(parseArgs(['validate', 'x.xml', '--format', 'bogus']), { client }, io)).rejects.toBeInstanceOf(
      UsageError,
    )
    expect(calls).toHaveLength(0)
  })

  it('sends franceCtc only when --france-ctc is given', async () => {
    const { client, calls } = fakeClient()
    await runValidate(parseArgs(['validate', 'x.xml', '--france-ctc']), { client }, recordingIO('<x/>').io)
    await runValidate(parseArgs(['validate', 'x.xml']), { client }, recordingIO('<x/>').io)
    expect(arg(calls[0], 1).franceCtc).toBe(true)
    expect(arg(calls[1], 1).franceCtc).toBeUndefined()
  })
})

/**
 * A fake client that returns (or throws) one behaviour per call, in order. The
 * batch loop calls validate once per file in file order, so the array lines up
 * with the file list. Errors are thrown, results are returned.
 */
function queueClient(behaviors: unknown[]): { client: BeliqClient; calls: Call[] } {
  const calls: Call[] = []
  let i = 0
  const client = {
    validate: async (...args: unknown[]) => {
      calls.push({ method: 'validate', args })
      const b = behaviors[i++]
      if (b instanceof Error) throw b
      return b
    },
  } as unknown as BeliqClient
  return { client, calls }
}

describe('validate command (batch)', () => {
  it('validates many files and returns 0 when all pass', async () => {
    const { client, calls } = queueClient([fixture('validate-valid.json'), fixture('validate-valid.json')])
    const { io, out } = recordingIO({ 'a.xml': '<a/>', 'b.xml': '<b/>' })
    const code = await runValidate(parseArgs(['validate', 'a.xml', 'b.xml']), { client }, io)
    expect(code).toBe(0)
    expect(calls).toHaveLength(2)
    expect(out()).toContain('PASS')
    expect(out()).toContain('2 files: 2 passed, 0 failed, 0 errored')
  })

  it('returns 1 when any document is invalid', async () => {
    const { client } = queueClient([fixture('validate-valid.json'), fixture('validate-invalid.json')])
    const { io, out } = recordingIO({ 'a.xml': '<a/>', 'b.xml': '<b/>' })
    const code = await runValidate(parseArgs(['validate', 'a.xml', 'b.xml']), { client }, io)
    expect(code).toBe(1)
    expect(out()).toContain('FAIL')
    expect(out()).toContain('2 files: 1 passed, 1 failed, 0 errored')
  })

  it('records a per-file API error, keeps checking the rest, and returns 3', async () => {
    const err = new BeliqApiError('unsupported format', { status: 400, code: 'UNSUPPORTED_FORMAT' })
    const { client, calls } = queueClient([fixture('validate-valid.json'), err])
    const { io, out } = recordingIO({ 'ok.xml': '<a/>', 'bad.txt': 'nope' })
    const code = await runValidate(parseArgs(['validate', 'ok.xml', 'bad.txt']), { client }, io)
    expect(code).toBe(3)
    expect(calls).toHaveLength(2)
    expect(out()).toContain('ERROR')
    expect(out()).toContain('UNSUPPORTED_FORMAT')
    expect(out()).toContain('2 files: 1 passed, 0 failed, 1 errored')
  })

  it('keeps checking the rest after a file it cannot read', async () => {
    const { client, calls } = queueClient([fixture('validate-valid.json')])
    const { io, out } = recordingIO({ 'b.xml': '<b/>' })
    const code = await runValidate(parseArgs(['validate', 'missing.xml', 'b.xml', '--json']), { client }, io)
    expect(code).toBe(3)
    expect(calls).toHaveLength(1)
    const report = JSON.parse(out())
    expect(report).toMatchObject({ total: 2, passed: 1, errored: 1 })
    expect(report.results[0].message).not.toMatch(/^not checked: /)
  })

  it('fails fast on a fatal API status without hammering every file', async () => {
    const err = new BeliqApiError('invalid api key', { status: 401, code: 'UNAUTHORIZED' })
    const { client, calls } = queueClient([err, fixture('validate-valid.json')])
    const { io } = recordingIO({ 'a.xml': '<a/>', 'b.xml': '<b/>' })
    await expect(
      runValidate(parseArgs(['validate', 'a.xml', 'b.xml']), { client }, io),
    ).rejects.toBeInstanceOf(BeliqApiError)
    expect(calls).toHaveLength(1)
  })

  it('emits a batch report object on --json', async () => {
    const { client } = queueClient([fixture('validate-valid.json'), fixture('validate-invalid.json')])
    const { io, out } = recordingIO({ 'a.xml': '<a/>', 'b.xml': '<b/>' })
    const code = await runValidate(parseArgs(['validate', 'a.xml', 'b.xml', '--json']), { client }, io)
    expect(code).toBe(1)
    const report = JSON.parse(out())
    expect(report).toMatchObject({ total: 2, passed: 1, failed: 1, errored: 0, stoppedAt: null })
    expect(report.results[0]).toMatchObject({ file: 'a.xml', status: 'pass', valid: true })
    expect(report.results[1]).toMatchObject({ file: 'b.xml', status: 'fail', valid: false })
    expect(report.results[1].errors[0].ruleId).toBe('BR-DE-15')
  })

  it('flips a valid-with-warnings file to failed under --fail-on warning', async () => {
    const { client } = queueClient([fixture('validate-valid.json'), fixture('validate-valid.json')])
    const { io, out } = recordingIO({ 'a.xml': '<a/>', 'b.xml': '<b/>' })
    const code = await runValidate(
      parseArgs(['validate', 'a.xml', 'b.xml', '--fail-on', 'warning']),
      { client },
      io,
    )
    expect(code).toBe(1)
    expect(out()).toContain('2 files: 0 passed, 2 failed, 0 errored')
  })

  it('rejects mixing stdin with other inputs', async () => {
    const { client } = queueClient([])
    const { io } = recordingIO({ '-': '<a/>', 'b.xml': '<b/>' })
    await expect(
      runValidate(parseArgs(['validate', '-', 'b.xml']), { client }, io),
    ).rejects.toBeInstanceOf(UsageError)
  })

  it('is a usage error when the inputs expand to no files', async () => {
    const { client } = queueClient([])
    const io = { ...recordingIO().io, expandInputs: async () => [] }
    await expect(
      runValidate(parseArgs(['validate', 'emptydir']), { client }, io),
    ).rejects.toBeInstanceOf(UsageError)
  })

  it('keeps a directory holding one invoice in batch mode', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'beliq-cli-batch-'))
    try {
      const file = path.join(dir, 'only.xml')
      await writeFile(file, '<a/>')
      const { client, calls } = queueClient([fixture('validate-valid.json')])
      const out: string[] = []
      const io: IO = { ...nodeIO(), stdout: (chunk) => out.push(String(chunk)), stderr: () => {} }

      const code = await runValidate(parseArgs(['validate', dir, '--json']), { client }, io)

      expect(code).toBe(0)
      expect(calls).toHaveLength(1)
      const report = JSON.parse(out.join(''))
      expect(report).toMatchObject({ total: 1, passed: 1, failed: 0, errored: 0 })
      expect(report.results[0]).toMatchObject({ file, status: 'pass', valid: true })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('sends franceCtc for every file in a batch', async () => {
    const { client, calls } = queueClient([fixture('validate-valid.json'), fixture('validate-valid.json')])
    const { io } = recordingIO({ 'a.xml': '<a/>', 'b.xml': '<b/>' })
    await runValidate(parseArgs(['validate', 'a.xml', 'b.xml', '--france-ctc']), { client }, io)
    expect(calls.map((c) => arg(c, 1).franceCtc)).toEqual([true, true])
  })
})

describe('me command', () => {
  it('prints a human account summary', async () => {
    const { client } = fakeClient()
    const { io, out } = recordingIO()
    const code = await runMe(parseArgs(['me']), { client }, io)
    expect(code).toBe(0)
    expect(out()).toContain('org Acme GmbH')
    expect(out()).toContain('plan Growth')
    expect(out()).toContain('quota 137/10000 used')
  })
})

describe('parse command', () => {
  it('lists each parse warning under the summary', async () => {
    const { client } = fakeClient({
      parse: {
        format: 'cii',
        invoice: { number: 'INV-1', lines: [{}] },
        warnings: [
          {
            code: 'PARSE_NOT_RETURNED',
            message: 'The document holds elements that this response does not return.',
            terms: ['BG-16', 'BG-23'],
            elements: [{ path: '/a/b', count: 1 }, { path: '/a/c', count: 2 }],
          },
          { code: 'PARSE_VALUE_NOT_FOUND', message: 'No value was found.', field: 'dueDate' },
        ],
      },
    })
    const { io, out } = recordingIO('<x/>')
    await runParse(parseArgs(['parse', 'x.xml']), { client }, io)
    expect(out()).toBe(
      [
        'Parsed a cii document: invoice INV-1, 1 line',
        '2 warnings:',
        '- PARSE_NOT_RETURNED: The document holds elements that this response does not return. Terms: BG-16, BG-23. 2 element paths; --json lists them.',
        '- PARSE_VALUE_NOT_FOUND (field dueDate): No value was found.',
        '',
      ].join('\n'),
    )
  })

  it('says which embedded file of a PDF it read, and speaks of no verdict', async () => {
    const { client } = fakeClient({
      parse: {
        format: 'cii',
        invoice: { number: 'INV-1', lines: [{}] },
        warnings: [],
        pdfInput: {
          containerChecked: false,
          attachmentName: 'factur-x.xml',
          attachmentFoundBy: 'associated-file',
          attachmentCandidates: 2,
        },
      },
    })
    const { io, out } = recordingIO('%PDF-1.7')
    await runParse(parseArgs(['parse', 'x.pdf']), { client }, io)
    expect(out()).toBe(
      [
        'Parsed a cii document: invoice INV-1, 1 line',
        'PDF input: the invoice was read from the embedded XML "factur-x.xml" (found by associated-file). The PDF itself was not checked. 2 embedded files could be taken for the invoice, and nothing compared them.',
        '',
      ].join('\n'),
    )
  })

  it('prints a one-line summary', async () => {
    const { client } = fakeClient()
    const { io, out } = recordingIO('<x/>')
    const code = await runParse(parseArgs(['parse', 'x.xml']), { client }, io)
    expect(code).toBe(0)
    expect(out()).toContain('Parsed a cii (profile xrechnung) document: invoice INV-1, 1 line, gross 1190 EUR')
  })
})

describe('generate command', () => {
  it('prints the XML to stdout, the summary to stderr, and maps the inputs', async () => {
    const { client, calls } = fakeClient()
    const { io, out, err } = recordingIO('{"number":"1"}')
    const code = await runGenerate(parseArgs(['generate', 'inv.json', '--standard', 'xrechnung']), { client }, io)
    expect(code).toBe(0)
    expect(out()).toContain('<Invoice>generated</Invoice>')
    expect(err()).toContain('Generated a xrechnung xml document, checked against Schematron 1.2.3')
    const gen = calls.find((c) => c.method === 'generate')
    expect(arg(gen, 0).standard).toBe('xrechnung')
    expect(arg(gen, 0).output).toBe('xml')
    expect(arg(gen, 0).verify).toBe(true)
    expect(arg(gen, 0).invoice).toEqual({ number: '1' })
  })

  it('sends verify:false with --no-verify', async () => {
    const { client, calls } = fakeClient()
    const { io } = recordingIO('{"number":"1"}')
    await runGenerate(parseArgs(['generate', 'inv.json', '--standard', 'xrechnung', '--no-verify']), { client }, io)
    expect(arg(calls.find((c) => c.method === 'generate'), 0).verify).toBe(false)
  })

  it('writes to a file with --output instead of stdout', async () => {
    const { client } = fakeClient()
    const { io, files, out } = recordingIO('{"number":"1"}')
    await runGenerate(parseArgs(['generate', 'inv.json', '--standard', 'xrechnung', '--output', 'out.xml']), { client }, io)
    expect(files).toHaveLength(1)
    expect(files[0].path).toBe('out.xml')
    expect(out()).toBe('')
  })

  it('says the check was on the invoice XML and names the kind of PDF', async () => {
    const { client } = fakeClient({
      generate: {
        contentType: 'application/pdf',
        bytes: new Uint8Array([1]),
        validationResult: { valid: true, format: 'ubl', errors: [], warnings: [], verificationBadgeLabel: 'Authority-checked' },
        meta: { schematronVersion: '1.2.3', pdfKind: 'visualization' },
      },
    })
    const { io, err } = recordingIO('{"number":"1"}')
    await runGenerate(
      parseArgs(['generate', 'inv.json', '--standard', 'xrechnung', '--pdf', '--output', 'o.pdf']),
      { client },
      io,
    )
    expect(err()).toBe(
      'Generated a xrechnung pdf document (visualization); invoice XML checked against Schematron 1.2.3, Authority-checked. Written to o.pdf (1 bytes).',
    )
  })

  it('names a France CTC block in the verdict of a generated document', async () => {
    const { client } = fakeClient({
      generate: { ...sealResult, validationResult: fixture('live-validate-france-previous.json') },
    })
    const { io, err } = recordingIO('{"number":"1"}')
    const code = await runGenerate(parseArgs(['generate', 'inv.json', '--standard', 'facturx']), { client }, io)
    expect(err()).toMatch(/^A plateforme agréée refuses .*BR-FR-05_BT-22_AAB.*\nGenerated a facturx xml document/)
    // The exit contract: exit 1 is validate's, and generate returns the document it was given.
    expect(code).toBe(0)
  })

  it('carries the France CTC blocking rule ids in --json without --seal', async () => {
    const france = fixture('live-validate-france-previous.json') as ValidationResult
    const { client } = fakeClient({ generate: { ...sealResult, validationResult: france } })
    const { io, out } = recordingIO('{"number":"1"}')
    await runGenerate(parseArgs(['generate', 'inv.json', '--standard', 'facturx', '--json']), { client }, io)
    const printed = JSON.parse(out()) as Record<string, unknown>
    expect(printed.franceCtcBlockingRuleIds).toEqual(france.franceCtcBlockingRuleIds)
    expect(printed.validationResult).toBeUndefined()
  })

  it('rejects a PDF result without --output', async () => {
    const { client } = fakeClient({
      generate: { contentType: 'application/pdf', bytes: new Uint8Array([1, 2]), meta: {} },
    })
    const { io } = recordingIO('{"number":"1"}')
    await expect(
      runGenerate(parseArgs(['generate', 'inv.json', '--standard', 'zugferd', '--pdf']), { client }, io),
    ).rejects.toBeInstanceOf(UsageError)
  })

  // PDF output on an XML-only standard is a hard 400 unless the request names a
  // visual to render, and the CLI exposes no other way to ask for one.
  it('asks for the default visual with --pdf and for none without it', async () => {
    const { client, calls } = fakeClient({
      generate: { contentType: 'application/pdf', bytes: new Uint8Array([0x25, 0x50]), meta: {} },
    })
    const { io } = recordingIO('{"number":"1"}')
    await runGenerate(
      parseArgs(['generate', 'inv.json', '--standard', 'xrechnung', '--pdf', '--output', 'out.pdf']),
      { client },
      io,
    )
    expect(arg(calls.find((c) => c.method === 'generate'), 0).template).toBe('standard')

    const xml = fakeClient()
    await runGenerate(
      parseArgs(['generate', 'inv.json', '--standard', 'xrechnung']),
      { client: xml.client },
      recordingIO('{"number":"1"}').io,
    )
    expect(arg(xml.calls.find((c) => c.method === 'generate'), 0).template).toBeUndefined()
  })

  // extended-ctc-fr is Factur-X only; the API answers it on zugferd with 422
  // PROFILE_STANDARD_MISMATCH, so the flag is refused before the call.
  it('refuses a --facturx-profile the standard does not accept, naming the legal ones', async () => {
    const { client, calls } = fakeClient()
    const { io } = recordingIO('{"number":"1"}')
    await expect(
      runGenerate(
        parseArgs(['generate', 'inv.json', '--standard', 'zugferd', '--facturx-profile', 'extended-ctc-fr']),
        { client },
        io,
      ),
    ).rejects.toThrow('basicwl, en16931, extended')
    expect(calls.find((c) => c.method === 'generate')).toBeUndefined()
  })

  it('passes extended-ctc-fr through on facturx', async () => {
    const { client, calls } = fakeClient()
    const { io } = recordingIO('{"number":"1"}')
    await runGenerate(
      parseArgs(['generate', 'inv.json', '--standard', 'facturx', '--facturx-profile', 'extended-ctc-fr']),
      { client },
      io,
    )
    expect(arg(calls.find((c) => c.method === 'generate'), 0).facturxProfile).toBe('extended-ctc-fr')
  })

  // Outside the family the SDK drops the flag, and xrechnung's own table holds
  // only 'xrechnung', so an unguarded check would refuse a call that works.
  it('does not refuse --facturx-profile outside the Factur-X / ZUGFeRD family', async () => {
    const { client, calls } = fakeClient()
    const { io } = recordingIO('{"number":"1"}')
    const code = await runGenerate(
      parseArgs(['generate', 'inv.json', '--standard', 'xrechnung', '--facturx-profile', 'en16931']),
      { client },
      io,
    )
    expect(code).toBe(0)
    expect(calls.filter((c) => c.method === 'generate')).toHaveLength(1)
  })

  it('rejects a non-JSON invoice as a usage error', async () => {
    const { client } = fakeClient()
    const { io } = recordingIO('not json at all')
    await expect(
      runGenerate(parseArgs(['generate', 'inv.json', '--standard', 'xrechnung']), { client }, io),
    ).rejects.toBeInstanceOf(UsageError)
  })

  it('requires --standard', async () => {
    const { client } = fakeClient()
    const { io } = recordingIO('{"number":"1"}')
    await expect(runGenerate(parseArgs(['generate', 'inv.json']), { client }, io)).rejects.toBeInstanceOf(UsageError)
  })

  const sealResult = {
    contentType: 'application/xml',
    bytes: new TextEncoder().encode('<Invoice>sealed</Invoice>'),
    xml: '<Invoice>sealed</Invoice>',
    sha256: 'abc123def',
    validationResult: { valid: true, format: 'cii', errors: [], warnings: [], schematronVersion: '1.2.3' },
    meta: { schematronVersion: '1.2.3', rulesetSha256: 'ruleset-99', livemode: false },
  }

  it('requests the seal and prints sha256 + verdict to stderr with --seal', async () => {
    const { client, calls } = fakeClient({ generate: sealResult })
    const { io, out, err } = recordingIO('{"number":"1"}')
    const code = await runGenerate(
      parseArgs(['generate', 'inv.json', '--standard', 'xrechnung', '--seal']),
      { client },
      io,
    )
    expect(code).toBe(0)
    expect(arg(calls.find((c) => c.method === 'generate'), 0).seal).toBe(true)
    expect(out()).toContain('<Invoice>sealed</Invoice>')
    expect(err()).toContain('sha256 abc123def')
    expect(err()).toContain('Verdict: VALID.')
    expect(err()).toContain('(sandbox)')
  })

  it('includes sha256, rulesetSha256, and validationResult in --seal --json output', async () => {
    const { client } = fakeClient({ generate: sealResult })
    const { io, out } = recordingIO('{"number":"1"}')
    await runGenerate(
      parseArgs(['generate', 'inv.json', '--standard', 'xrechnung', '--seal', '--json']),
      { client },
      io,
    )
    const parsed = JSON.parse(out())
    expect(parsed.sha256).toBe('abc123def')
    expect(parsed.rulesetSha256).toBe('ruleset-99')
    expect(parsed.validationResult.valid).toBe(true)
    expect(parsed.livemode).toBe(false)
  })

  it('asks for the envelope without --seal too, and prints the check depth but no hash', async () => {
    const labelled = {
      ...sealResult,
      validationResult: {
        ...sealResult.validationResult,
        verificationBadge: 'structure-checked',
        verificationBadgeLabel: 'Schema-checked',
      },
    }
    const { client, calls } = fakeClient({ generate: labelled })
    const { io, err } = recordingIO('{"number":"1"}')
    await runGenerate(parseArgs(['generate', 'inv.json', '--standard', 'xrechnung']), { client }, io)
    expect(arg(calls.find((c) => c.method === 'generate'), 0).seal).toBe(true)
    expect(err()).toBe('Generated a xrechnung xml document, checked against Schematron 1.2.3, Schema-checked (sandbox).')
  })

  it('puts the badge and its label into --json without --seal, and no verdict object', async () => {
    const labelled = {
      ...sealResult,
      validationResult: {
        ...sealResult.validationResult,
        verificationBadge: 'authority-verified',
        verificationBadgeLabel: 'Authority-checked',
      },
    }
    const { client } = fakeClient({ generate: labelled })
    const { io, out } = recordingIO('{"number":"1"}')
    await runGenerate(parseArgs(['generate', 'inv.json', '--standard', 'xrechnung', '--json']), { client }, io)
    const parsed = JSON.parse(out())
    expect(parsed.verificationBadge).toBe('authority-verified')
    expect(parsed.verificationBadgeLabel).toBe('Authority-checked')
    expect(parsed.validationResult).toBeUndefined()
    expect(parsed.sha256).toBeUndefined()
  })

  it('marks a verdict that came with no badge label', async () => {
    const { client } = fakeClient({ generate: sealResult })
    const { io, err } = recordingIO('{"number":"1"}')
    await runGenerate(parseArgs(['generate', 'inv.json', '--standard', 'xrechnung']), { client }, io)
    expect(err()).toContain(', check depth not stated (sandbox).')
  })

  it('says a document generated with --no-verify was not validated, and names no depth', async () => {
    const unverified = {
      ...sealResult,
      // What the API sends for verify: false. `valid` is false there, so a
      // renderer that read it first would call the document INVALID.
      validationResult: { valid: false, verified: false, format: 'cii', errors: [], warnings: [] },
    }
    const { client } = fakeClient({ generate: unverified })
    const { io, err } = recordingIO('{"number":"1"}')
    await runGenerate(
      parseArgs(['generate', 'inv.json', '--standard', 'xrechnung', '--no-verify', '--seal']),
      { client },
      io,
    )
    expect(err()).toBe(
      'Generated a xrechnung xml document, not validated (sandbox). sha256 abc123def. Verdict: NOT VALIDATED.',
    )
  })
})

describe('convert command', () => {
  it('prints the converted XML and maps the target format', async () => {
    const { client, calls } = fakeClient()
    const { io, out } = recordingIO('<x/>')
    const code = await runConvert(parseArgs(['convert', 'x.xml', '--target-format', 'ubl']), { client }, io)
    expect(code).toBe(0)
    expect(out()).toContain('<Invoice>converted</Invoice>')
    expect(arg(calls.find((c) => c.method === 'convert'), 1).targetFormat).toBe('ubl')
  })

  it('requires --target-format', async () => {
    const { client } = fakeClient()
    const { io } = recordingIO('<x/>')
    await expect(runConvert(parseArgs(['convert', 'x.xml']), { client }, io)).rejects.toBeInstanceOf(UsageError)
  })

  it('prints the CII XML an XML source converted to facturx comes back as', async () => {
    const { client } = fakeClient({
      convert: {
        contentType: 'application/xml',
        bytes: new TextEncoder().encode('<rsm:CrossIndustryInvoice/>'),
        meta: { sourceFormat: 'cii', targetFormat: 'facturx', lostElementsCount: 0 },
      },
    })
    const { io, out, err } = recordingIO('<x/>')
    const code = await runConvert(parseArgs(['convert', 'x.xml', '--target-format', 'facturx']), { client }, io)
    expect(code).toBe(0)
    expect(out()).toBe('<rsm:CrossIndustryInvoice/>\n')
    expect(err()).toBe('Converted cii to facturx, returned as XML. The API validated the converted XML before returning it.')
  })

  it('refuses a PDF source for a hybrid target without --output before calling the API', async () => {
    const { client, calls } = fakeClient()
    const { io } = recordingIO('%PDF-1.7 ...')
    await expect(
      runConvert(parseArgs(['convert', 'x.pdf', '--target-format', 'facturx']), { client }, io),
    ).rejects.toBeInstanceOf(UsageError)
    expect(calls).toHaveLength(0)
  })

  it('writes a PDF that came back to --output and names both PDF paths', async () => {
    const { client } = fakeClient({
      convert: { contentType: 'application/pdf', bytes: new Uint8Array([1, 2]), meta: { targetFormat: 'facturx' } },
    })
    const { io, err, files } = recordingIO('%PDF-1.7 ...')
    await runConvert(parseArgs(['convert', 'x.pdf', '--target-format', 'facturx', '--output', 'o.pdf']), { client }, io)
    expect(files).toEqual([{ path: 'o.pdf', bytes: new Uint8Array([1, 2]) }])
    expect(err()).toBe(
      `Converted to facturx, returned as a PDF. The API validated the invoice XML before returning it. ${CONVERT_PDF_LINE} Written to o.pdf (2 bytes).`,
    )
    expect(err()).not.toContain('the PDF around it was not checked')
  })

  it('lists each lost element on --json as the object the API sent', async () => {
    // From the worked example at https://docs.beliq.eu/api-reference/convert/#lostelement-schema
    const lost: LostElement = {
      path: '/Invoice/{urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2}AccountingSupplierParty/{urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2}Party/cbc:EndpointID',
      value: null,
      reason: 'Peppol endpoint stripped (target is not peppol-bis)',
      severity: 'info',
      acceptableLoss: true,
    }
    const { client } = fakeClient({
      convert: {
        contentType: 'application/xml',
        bytes: new TextEncoder().encode('<Invoice/>'),
        meta: { sourceFormat: 'ubl', targetFormat: 'ubl', lostElementsCount: 1, lostElements: [lost] },
      },
    })
    const { io, out } = recordingIO('<x/>')
    await runConvert(parseArgs(['convert', 'x.xml', '--target-format', 'ubl', '--json']), { client }, io)
    const parsed = JSON.parse(out())
    expect(parsed.lostElementsCount).toBe(1)
    expect(parsed.lostElements).toEqual([lost])
  })

  it('passes on the truncation entry of a list past the header cap, with the exact count', async () => {
    const truncated: LostElementsTruncated = {
      truncated: true,
      reason: 'Audit list exceeded 6144 bytes (412 entries); see X-Lost-Elements-Count for the exact count.',
    }
    const { client } = fakeClient({
      convert: {
        contentType: 'application/xml',
        bytes: new TextEncoder().encode('<Invoice/>'),
        meta: { sourceFormat: 'ubl', targetFormat: 'cii', lostElementsCount: 412, lostElements: [truncated] },
      },
    })
    const { io, out } = recordingIO('<x/>')
    await runConvert(parseArgs(['convert', 'x.xml', '--target-format', 'cii', '--json']), { client }, io)
    const parsed = JSON.parse(out())
    expect(parsed.lostElementsCount).toBe(412)
    expect(parsed.lostElements).toEqual([truncated])
  })

  it('names the count of lost elements as what the engine recorded', async () => {
    const { client } = fakeClient({
      convert: {
        contentType: 'application/xml',
        bytes: new TextEncoder().encode('<Invoice/>'),
        meta: { sourceFormat: 'ubl', targetFormat: 'ubl', lostElementsCount: 2 },
      },
    })
    const { io, err } = recordingIO('<x/>')
    await runConvert(parseArgs(['convert', 'x.xml', '--target-format', 'ubl']), { client }, io)
    expect(err()).toContain('The engine recorded 2 source element(s) with no target equivalent.')
  })

  it('rejects an unknown --target-profile before calling the API', async () => {
    const { client, calls } = fakeClient()
    const { io } = recordingIO('<x/>')
    await expect(
      runConvert(parseArgs(['convert', 'x.xml', '--target-format', 'ubl', '--target-profile', 'bogus']), { client }, io),
    ).rejects.toThrow('--target-profile must be one of: basicwl, en16931, extended, extended-ctc-fr')
    expect(calls).toHaveLength(0)
  })

  it('passes a known --target-profile through', async () => {
    const { client, calls } = fakeClient({
      convert: { contentType: 'application/pdf', bytes: new Uint8Array([1]), meta: { targetFormat: 'zugferd' } },
    })
    const { io } = recordingIO('<x/>')
    await runConvert(
      parseArgs(['convert', 'x.xml', '--target-format', 'zugferd', '--target-profile', 'extended', '--output', 'o.pdf']),
      { client },
      io,
    )
    expect(arg(calls.find((c) => c.method === 'convert'), 1).targetProfile).toBe('extended')
  })
})

describe('validate command on a France CTC block', () => {
  // An answer of the live API under `Beliq-Ruleset: previous`, recorded on
  // 2026-10-11. No flag of this CLI sends that header: an organisation whose
  // ruleset channel is `previous` gets this answer with none.
  const blocked = fixture('live-validate-france-previous.json') as ValidationResult

  it('exits 1 on a VALID verdict under the default --fail-on', async () => {
    const { client } = fakeClient({ validate: blocked })
    const { io, out } = recordingIO('<x/>')
    const code = await runValidate(parseArgs(['validate', 'fr.xml']), { client }, io)
    expect(blocked.valid).toBe(true)
    expect(blocked.errors).toEqual([])
    expect(code).toBe(1)
    expect(out()).toContain('VALID  cii  Authority-checked')
    expect(out()).toContain('BR-FR-05_BT-22_AAB')
    expect(out()).toContain('This file is reported as failed (exit 1) under every --fail-on.')
  })

  it('reports the file as fail in a batch and in its JSON, with the ids passed on', async () => {
    const { client } = queueClient([fixture('live-validate-authority.json'), blocked])
    const { io, out } = recordingIO({ 'a.xml': '<a/>', 'fr.xml': '<b/>' })
    const code = await runValidate(parseArgs(['validate', 'a.xml', 'fr.xml', '--json']), { client }, io)
    expect(code).toBe(1)
    const report = JSON.parse(out())
    expect(report).toMatchObject({ total: 2, passed: 1, failed: 1 })
    expect(report.results[1]).toMatchObject({ file: 'fr.xml', status: 'fail', valid: true })
    expect(report.results[1].franceCtcBlockingRuleIds).toEqual(blocked.franceCtcBlockingRuleIds)
    expect(report.results[0].verificationBadgeLabel).toBe('Authority-checked')
  })
})
