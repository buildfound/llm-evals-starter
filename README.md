# llm-evals-starter

A small TypeScript starter for regression-testing LLM prompts. Cases live in JSON,
checks run in code, and failures return a non-zero exit code you can gate on in CI.
Fork it, read `src/` in one sitting, and replace the examples with your application's
cases. MIT licensed. No dashboard or hosted service required.

Eyeballing a few answers after each prompt edit makes it easy to miss an old
failure coming back. Small deterministic evals turn requirements into repeatable
checks: the output parses, the category is right, the invoice total is a number.
They test the contract you wrote; they do not prove general model quality.

## Pipeline

```mermaid
flowchart LR
  S["evals/*.json Suites"] --> V["Zod Validation + Prompt Registry"]
  V --> R["Bounded Worker Runner (repeats + timeout)"]
  R --> M["Model Adapter (Fixture / OpenAI / Anthropic)"]
  M --> C["Deterministic Checks + Optional llmJudge"]
  C --> A["Summary (pass^k, p50/p95 ms, tokens)"]
  A --> O["Table + JSON Report + Baseline Diff + Exit Code"]
```

## Quick start

Requires Node **20.12+** (native `.env` loading; CI runs Node 22) and npm.

```sh
git clone https://github.com/buildfound/llm-evals-starter.git
cd llm-evals-starter
npm install
npm run evals -- --offline
```

Real offline output from the included suites and fixtures:

```text
┌─────────┬────────────────────────────┬────────┬────────┬───────────┬────────┬────────┬─────────┐
│ (index) │ case                       │ status │ passed │ pass rate │ pass^1 │ p50 ms │ skipped │
├─────────┼────────────────────────────┼────────┼────────┼───────────┼────────┼────────┼─────────┤
│ 0       │ 'invoice/consulting'       │ 'PASS' │ '1/1'  │ '100.0%'  │ '100%' │ 1.2    │ 0       │
│ 1       │ 'support/duplicate-charge' │ 'PASS' │ '1/1'  │ '100.0%'  │ '100%' │ 1      │ 0       │
│ 2       │ 'support/login'            │ 'PASS' │ '1/1'  │ '100.0%'  │ '100%' │ 0.9    │ 0       │
└─────────┴────────────────────────────┴────────┴────────┴───────────┴────────┴────────┴─────────┘
PASS (offline); 3/3 cases; pass^1 100.0%; latency p50 1.0ms / p95 1.2ms; tokens 0; per-case threshold 1
```

All three included cases pass with the checked-in sample fixtures. Offline mode
makes no API calls and needs no API key. Run commands from the repo root.

### Live runs (OpenAI and Anthropic)

```sh
cp .env.example .env
# Set OPENAI_API_KEY (or ANTHROPIC_API_KEY) in .env.
npm run evals
```

- **OpenAI (default):** Uses the official SDK and
  [Chat Completions](https://developers.openai.com/api/reference/typescript/resources/chat/subresources/completions/methods/create),
  defaulting to `gpt-4.1-mini` (`OPENAI_MODEL`) and temperature 0.
- **Anthropic:** Uses a lightweight native `fetch` adapter in `src/models/anthropic.ts`
  with zero extra dependencies, defaulting to `claude-sonnet-4-5` (`ANTHROPIC_MODEL`).

```sh
# Evaluate with Anthropic
npm run evals -- --provider anthropic

# Evaluate a fast model while judging with a stronger model
npm run evals -- --model gpt-4.1-mini --judge-model gpt-4.1
npm run evals -- --provider anthropic --model claude-haiku-4-5 --judge-model claude-sonnet-4-5
```

Keys are read only when generating; exported environment variables take precedence
over `.env`. Live runs send inputs to the configured provider and incur its API charges.

Record outputs for later offline replay:

```sh
npm run evals -- --record --repeat 3
npm run evals -- --offline --repeat 3
```

`--record` is live-only. It merges generated text into `fixtures/outputs.json`,
preserves unrelated cases, and stores all repeat samples as an array. It also
records outputs whose checks failed: a recording is evidence, not an approval.
Review the fixture diff before committing it. Missing or malformed fixture files
produce errors; recording can create a missing file but will not replace malformed
JSON. The bundled fixtures are hand-written sample outputs, not live measurements.

## Layout

```text
evals/                 Default JSON suites
fixtures/outputs.json  Recorded outputs keyed by suite/case
examples/              Intentionally failing suite and matching fixture (opt-in)
src/prompts/           Prompt registry, two templates, {{var}} substitution
src/schemas.ts         Named Zod output schemas
src/checks.ts          Typed checks and optional JSON-mode model judge
src/model.ts           Provider-independent generate interface with optional token usage
src/models/            Fixture, OpenAI, and native-fetch Anthropic adapters
src/runner.ts          Workers, timeout, repeats, pass^k, p50/p95 latency, token totals
src/reporters.ts       Console table, JSON reports, baseline comparison
src/cli.ts             CLI options (--provider, --model, --judge-model, etc.)
tests/                 No-network tests using node:test
```

## Write a suite

Save this as `evals/my-support.json`:

```json
{
  "name": "my-support",
  "prompt": "support-ticket",
  "cases": [
    {
      "id": "refund",
      "input": { "ticket": "I was charged twice. Please refund one charge." },
      "checks": [
        { "type": "jsonSchema", "schema": "supportTicket" },
        { "type": "jsonPath", "path": "category", "value": "billing" },
        { "type": "maxLength", "value": 100 }
      ]
    }
  ]
}
```

Run `npm run evals -- --suite my-support --record` to generate its fixtures,
then `npm run evals -- --offline --suite my-support` to replay them.
Names and IDs use letters, numbers, underscores or hyphens; case IDs are unique
within a suite, suite names across files. The suite name is independent of the
filename. All `evals/*.json` files are validated before filtering, with filenames
and field paths in errors. Unknown fields, missing template variables, invalid
regexes, and unknown schemas are rejected.

Templates accept string variables, for example `{{ticket}}`. Missing variables
fail; inserted text is never expanded a second time. To add a prompt, register it
in `src/prompts/index.ts`; `suiteSchema` in `src/suites.ts` derives valid prompt
keys directly from that registry. Add output contracts in `src/schemas.ts` using
Zod. Despite the check name, `jsonSchema` refers to a registered **Zod schema**,
not a JSON Schema document.

## Checks

Each check returns `{ pass, reason }`; judge results also include
`nonDeterministic`, optional `usage`, and offline judge results include `skipped`.

| Type | Check fields | Meaning |
| --- | --- | --- |
| `equals` | `value: string` | Exact output text, including whitespace |
| `contains` | `value: string`, `caseInsensitive?: boolean` | Substring present |
| `notContains` | Same as `contains` | Substring absent |
| `regex` | `pattern: string`, `flags?: string` | JavaScript regex matches; escape backslashes in JSON |
| `jsonSchema` | `schema: string` | Parse JSON and validate with a named Zod schema |
| `jsonPath` | `path: string`, `value: JSON value` | Deep equality at a simple dotted path, e.g. `items.0.total` |
| `maxLength` | `value: nonnegative integer` | Maximum UTF-16 code units (`string.length`) |
| `llmJudge` | `rubric: string` | Non-deterministic JSON-mode model verdict with a reason |

JSON checks require plain JSON, without Markdown fences. Dotted paths support
object keys and array indices, with no wildcards, bracket notation, or escaped
dots. JSON equality compares values, not serialized key order. A missing path
fails, including when the expected value is `null`.

A judge check looks like `{ "type": "llmJudge", "rubric": "The response answers the request without inventing facts." }`.
It requests JSON output (`responseFormat: 'json'`, mapped to OpenAI's `json_object`
mode and strict JSON guidance on Anthropic) and strips optional Markdown ```` ```json ````
fences as a safe fallback before `JSON.parse`. By default it uses the same live
model; pass `--judge-model <id>` on the CLI (or `judge` in `runSuites` options)
to judge with a stronger model while evaluating a faster one. Offline runs label
judges `SKIP`; skipped checks never count as passes. A case with deterministic
checks can pass those checks offline, while a judge-only case fails the gate
because nothing was evaluated.

## Repeats, pass^k, thresholds and baselines

```sh
npm run evals -- --repeat 10 --threshold 0.9 --suite support --json reports/current.json
npm run evals -- --offline --json reports/before.json
# Change a check or fixture, then compare:
npm run evals -- --offline --baseline reports/before.json --json reports/after.json
```

When a previously passing case breaks against a saved baseline, the CLI exits `1`
and prints the exact failure and regression diff:

```text
support/duplicate-charge #1 FAIL jsonPath: At category: expected "billing", got "other"
FAIL (offline); 2/3 cases; pass^1 66.7%; latency p50 0.9ms / p95 1.2ms; tokens 0; per-case threshold 1
Regressed: support/duplicate-charge
Newly passing: none
```

Each attempt must pass every evaluated check. Each case reports its passing
attempts divided by repeats (`pass rate`) and `pass^k` consistency (whether all `k`
repeats passed). The report summary aggregates `pass^k` across cases, `p50` and
`p95` attempt latency in milliseconds, and total input/output tokens reported by
providers. The default threshold is **1**: any failed attempt fails the case. An
explicit `--threshold 0.9` accepts 9/10 passes per case. A case with no successful
attempts always fails, even with threshold 0. Exit status is **1** if any case
fails its gate or configuration/file handling fails, otherwise **0**. One case's
success never compensates for another case's failure.

Baselines compare final verdicts for shared `suite/case` identities and print
regressed and newly passing cases. Added/removed cases and rate changes that do
not flip the verdict are not listed. Baseline comparison is informational and
does not change the current gate. Use matching thresholds, prompts and model
settings when comparing. JSON reports include outputs, per-attempt checks,
errors, timings, token usage, pass rates, `pass^k`, and run settings; keep
sensitive data out of committed reports and fixtures.

Offline repeats cycle recorded arrays, or replay a single string. They exercise
the runner but do not measure fresh model variability. Use live repeats for that.
Temperature 0 can still vary. Increase sampling with `--temperature 0.5` if useful.

`--concurrency 4` limits concurrent cases. Repeats within each case are sequential.
`--timeout 30000` limits each attempt, including its judge calls, in milliseconds.
Timeouts fail the attempt, abort the request, and swallow losing-branch rejections
so no unhandled rejections leak; OpenAI SDK retries are disabled. Custom adapters
should honor `AbortSignal`; ignored cancellation can leave work running in the
background. Timers cannot interrupt synchronous JavaScript such as an expensive
regex, so keep patterns and outputs bounded.

`npm run evals -- --help` lists all flags. `examples/failing.json` intentionally
expects the wrong category for `examples/failing-fixtures.json`. It is outside
`evals/`, so it cannot turn the default run red. To try it, use those files with
`runSuites` and `FixtureModel`, or copy the suite into `evals/` and merge its
fixture into `fixtures/outputs.json`.

## Development and CI

```sh
npm run typecheck
npm test
npm run build
node dist/cli.js --offline
```

`.github/workflows/evals.yml` runs on Node 22 with `npm ci`, typecheck, tests,
`npm run build`, `npm run evals -- --offline`, and `node dist/cli.js --offline`
on pushes and pull requests. It needs no secrets. Add an explicitly configured
live job if you need fresh model evidence; offline CI validates replayed outputs
and your evaluation logic.

## Limits

Fixtures go stale when prompts, inputs, or models change. Offline replay does
not execute a changed prompt. Re-record deliberately and review the results.
Deterministic checks only cover their assertions. LLM judges are non-deterministic,
can be wrong, and can be influenced by the output they judge. Pair them with
explicit checks. This starter does not include dataset versioning, dollar cost
estimation, a sandbox for untrusted regexes, or a complete JSONPath
implementation. Avoid running multiple recording processes against the same
fixture file.

Built by [BuildFound](https://buildfound.com). AI consulting and custom AI development. We put AI to work inside companies and build products for founders.

## License

[MIT](LICENSE), copyright 2026 Fekri Darkaoui.
