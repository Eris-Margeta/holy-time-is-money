# Contributing

Thank you for considering it. This repository is a method, a set of small
examples and a small CLI. Contributions to all three are welcome.

## What is most useful

- **Field reports.** You applied a practice and measured the result, good or
  bad. Numbers in either direction improve the chapters more than anything
  else. Use the "Field report" issue template.
- **Counter-examples.** A case where a practice here made things worse, or a
  rule in `audit` that flags something reasonable.
- **Cache formats.** A build tool whose cache statistics `cache-doctor` does
  not read. Include a real log excerpt.
- **Corrections.** Anything stated here that is wrong or overstated.

## Ground rules

1. **Numbers only where measured.** Say how: what was timed, how many runs,
   on what. If you did not measure it, write "not measured". No estimates
   presented as results, no "up to N times faster".
2. **No promises.** Describe what a practice does and when it applies.
   Results depend on the reader's project.
3. **Examples must run and check themselves.** Every `examples/NN-name/` has
   a `check.sh` that exits non-zero when the behaviour it claims does not
   hold. No dependencies beyond bash, Python 3 and Node.
4. **Plain language.** Short sentences. Each practice as: the problem, how
   to measure it, the fix, a minimal example.
5. **Nothing private.** No company names, host names, internal paths, or
   people's names in examples and reports. Anonymise logs before pasting.

## Working on the CLI

```sh
cd packages/cli
npm ci
npm test          # builds, then runs the test suite with node --test
```

- TypeScript, Node 18+, no runtime dependencies. Please keep it that way.
- Every rule in `src/rules.ts` needs a test with a positive and a negative
  case. A rule that fires on reasonable code costs the reader time, which is
  the opposite of the point.
- Tests that involve timing use real processes and generous bounds. If you
  add one, run the suite several times before sending it.
- `skill/` is the source of truth for the agent files; `npm run build`
  copies them into `packages/cli/templates/`. Edit them in `skill/`.

## Working on the examples

```sh
examples/run-all.sh        # one line per example
examples/run-all.sh -v     # full output
```

While changing one example, run its own `check.sh`, not the whole set. Run
everything once at the end.

## Pull requests

- One topic per pull request.
- Say what you ran and what it printed.
- New claims in the docs come with their measurement, or with "not measured".

By contributing you agree that your contribution is licensed under the MIT
license of this repository.
