# Offline benchmarks

Compare a trusted release ref and a trusted candidate ref with the same loopback model fixtures. The command runs each ref's build scripts, so do not use it on untrusted pull request refs. Run it in a development environment without production credentials. Both refs share the installed dependencies. The command refuses refs with different runtime dependency declarations, but it does not reproduce separate lockfile installations.

Install the repository's locked dependencies before you run the benchmark. From the repository root, run:

```bash
node scripts/benchmark/measure-refs.mjs \
  --released e4fc0784 --candidate c193a698 --wire openai --scenario app-code
```

The command prints a comparison and the report path. Use `--wire both` for both model API formats. Omit `--scenario` to run all recorded cases. The benchmark does not run in pull request CI.

Use the report to compare request counts, serialized request bytes, and the runtime's handling of scripted replies. Mock token counts describe how the runtime records usage. Local timings do not measure provider latency. Offline runs do not establish review quality or provider cost. See the [recorded comparison](audits/signoff-offline-measurement.md#7-exact-head-measurement-at-c193a698) for fixture differences and results.

Do not run a live comparison without explicit approval for the provider, cases, and quota. See the [live qualification plan](audits/signoff-provider.md#82-phase-1--gated-live-matched-replay-requires-explicit-authorization).
