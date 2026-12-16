# Evaluation checks

The project keeps deterministic, provider-free checks for evaluation data. These checks do not call a model or assess live review quality. The former live evaluation harness, model judge, scheduled sweep, and corpus-mining tools are retired. This page covers only the checks that remain.

## Offline semantic corpus

`tests-v3/semantic-eval.test.ts` scores pinned examples in `evals/corpus-historical-dogfood.json`. It checks the corpus schema, fixture hashes, expected findings, evidence anchors, and negative controls. It also checks each reference case against its declared scoring class.

The scorer is deterministic. It reads committed JSON and fixture files. It does not contact a model, a forge, or the network. The test protects the scorer and corpus contract. It does not measure a live model's ability to review a pull request.

`tests-v3/organic-regressions.test.ts` checks pinned regression records in `evals/organic-regressions.json`. It checks commit and review provenance, fixture hashes, and selected facts. Cases marked `unscored_unknown` remain unscored. The test does not convert them into passes or failures.

Both test files run as part of `npm test` in the TypeScript validation jobs. To run that suite, use:

```bash
npm test
```

The command builds the test output and runs the Node test suite. It does not run a model.

## Fork authorization checks

The fork review authorization code is `src/gates/fork-gate.ts`. `tests-v3/fork-gate.test.ts` checks its decisions, forge API requests, input validation, credential handling, and refusal paths. `tests-v3/fork-review-workflow.test.ts` checks the trusted workflow boundary and build order.

The fork workflow builds the gate from the trusted base-repository checkout. It builds the gate before it runs it. The review job builds trusted source before it verifies the current head and starts the review. Neither job checks out fork code. The build uses locked npm dependencies with install scripts disabled. See [Fork PR reviews](fork-review.md) for the security contract and maintainer configuration.

## Historical records

The dated evaluation reports and audit records remain historical evidence. They do not describe active commands, CI jobs, or model lanes. Do not use retired evaluation tooling as current operating guidance.
