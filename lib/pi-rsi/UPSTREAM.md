# pi-rsi upstream copy

`lib/pi-rsi/` vendors `packages/pi-rsi/src` from the pi checkout. The files
below are verbatim upstream copies except for the patches in `patches/`,
which are applied in filename order. Do not hand-edit a vendored file
without regenerating its patch: `node scripts/sync-pi-rsi.mjs --check`
fails when a hash here no longer matches the file.

Fork-only behavior stays outside this directory, in `lib/rsi-*.ts`. That
includes the RSI settings panel and API, pending replay plus consolidation,
and the in-process replay runner used when no `pi` CLI exists. Those files
are not compared against upstream and need no patch.

Static checks: this directory is linted by Biome (`npm run lint:rsi`), not
ESLint. `biome.json` turns the **formatter off** for this tree on purpose —
reformatting would change every hash in the table below and fight the patch
machinery. Never run `biome format --write` (or `biome check --write`) on
`lib/pi-rsi/`; fix the code, then regenerate the patch and hash instead.

- Source: `pi-1.4.0-source.tar -> packages/pi-rsi/src`
- Commit: `0ec0feb713bf94f029062254cb21226c2274b7e2`
- Copied: 2026-10-27
- Files: 28
- Patches: 15

## Local patches

Each patch is a unified diff against the upstream file. Keep it small enough
to replay on the next pi release; fork-only behavior belongs in `lib/rsi-*.ts`.

- `patches/extract.ts.patch` - Exports `parseExtractionArray` returning `{ rawCount, inputs }` so callers can distinguish a valid empty `[]` verdict from a non-empty array whose rows all failed validation, while keeping `parseExtraction` as a thin wrapper with unchanged behavior. Intended for upstream sync.
- `patches/extension.ts.patch` - Redacts `trigger`/`action`/`evidence`/`bounds`/`tags` before `rsi_remember` and `/rsi-remember` write, adds the `rsi_recall` tool, resolves a configured `/rsi-improve` model spec through a unique model id when its provider segment is stale or renamed (never guessing an ambiguous id) and refuses to substitute another model for an explicit spec that matches nothing (warning with the available list), and lets automatic recall opt into the rotation fallback (`fallback: true`) so a prompt that shares no token with any lesson still injects the least-exposed ones. Intended for upstream sync.
- `patches/improve/replay.ts.patch` - Types the replay environment as `NodeJS.ProcessEnv` for `@types/node` 25. Runtime behavior is unchanged.
- `patches/improve/evalset.ts.patch` - Exports `validateTask` so fork glue (`lib/rsi-eval-ingest.ts`) can re-validate a solidified eval case through the same path the pipeline uses, and threads the `split` provenance field through task validation so train/gate/sealed cases survive a solidify→reload round-trip. Intended for upstream sync.
- `patches/improve/types.ts.patch` - Adds the `EvalSplit` (`train`/`gate`/`sealed`) provenance division to eval tasks/results, plus `ImprovementIdentity`, `ImprovementControl`, and the `sealedSummary`/`sealedDetail`/`identity`/`control` report fields for the R8/R9/R10 credible-gain work. Intended for upstream sync.
- `patches/improve/gate.ts.patch` - Rejects a candidate gain that falls within the measured noise band (2σ of the control-run pass-rate spread), so promotion cannot be driven by run-to-run variance (R10). Intended for upstream sync.
- `patches/improve/run.ts.patch` - Splits evals into a gated feedback set (train+gate) and a held-out sealed set (reported only), records run provenance identity, and optionally measures a noise baseline by replaying the unmodified skill `PI_RSI_EVAL_CONTROL_RUNS` times (R8/R9/R10). Threads an optional `skillsRoot` through `resolveSkill` so global-scope skills can be improved. Intended for upstream sync.
- `patches/improve/skill-block.ts.patch` - Adds an optional `skillsRoot` override to `resolveSkill` so fork glue can point the improvement pipeline at the agent's user-level skills dir for global-scope skills. Intended for upstream sync.
- `patches/score.ts.patch` - Splits CJK runs into overlapping bigrams so a Chinese prompt can recall a Chinese lesson by partial overlap (the whitespace split left a whole sentence as one token, making 44% of a real store unreachable), scales a bigram below a whole word, drops a coincidental single-`action` overlap that used to inject an unrelated lesson, and adds the opt-in rotation fallback that walks the least-injected lessons when nothing matches, preferring this project and spilling over to the wider store only to fill the rotation, and — when a project owns no lessons at all — tries a *relevant* cross-project match before rotating, at a floor (8) no single term can reach, because an in-project-only search returned nothing for 12/12 real prompts against a 418-row store. Intended for upstream sync.
- `patches/types.ts.patch` - Adds the optional `fallback` flag to `ExperienceQuery` so only automatic recall rotates; an explicit `rsi_recall` search stays exact, and adds `MAX_EXPERIENCE_WEIGHT` (2) plus a numeric `Experience.maxWeight` so feedback can move weight away from its starting value. Intended for upstream sync.
- `patches/lock.ts.patch` - Adds an ownership token to the directory store lock so a late release after a stale-lock reclaim cannot delete the new holder's lock, raises the default wait to 10s for long write batches, and writes the owner file atomically with lock creation.
- `patches/gate.ts.patch` - Renames the legacy fraction-based `GatePolicy.maxRegression` field to `maxRegressions`, matching the count-based `improve/gate.ts` policy so one name means one thing. Intended for upstream sync.
- `patches/merge.ts.patch` - Uses the shared `MAX_EXPERIENCE_WEIGHT` ceiling when merging experiences instead of resetting `maxWeight` to 1, so feedback headroom survives consolidation. Intended for upstream sync.
- `patches/store.ts.patch` - Creates and normalizes experiences with `MAX_EXPERIENCE_WEIGHT` (2) while starting weight at 1, giving evidence-driven feedback room to move both up and down; previously every record was born at `maxWeight: 1` and clamped at its start value. Intended for upstream sync.
- `patches/improve/proposal.ts.patch` - Emits an `evidence: experience:<id>` citation for every lesson the deterministic proposer renders into the managed block (sanitised to the citation id alphabet so `|`, backticks or newlines cannot reshape the line), so the no-model path can be attributed like the model path. Intended for upstream sync.

## SHA-256

ddaccd1b702154369940e8bd217b1d12a106a29de2d3b4511f137e4678683cf6  attribution.ts
c15abd59d70240274bdb22f1923679f3ff6c2b02c1b1a9df2a355397f9d00bda  config.ts
da51359e2d1c4183b6d94f644b26a07b4bf8524c159980f9d8ebfa730f0d29d5  consolidate.ts
55fefde4af78568febf08a7a9ce3c9e287b6ed193006d8e6cb8e0627bc879e15  credit.ts
0363984ab4ed3f1d978ae69439fc6b2ec6c6e05b95dbc8a3b682edbdd78811ef  episode.ts
91d74ac4a04e5d2e0340f17fb3e10533e7c0d334d58d68661ed10bada0c4bb67  extension.ts
8b89cf728f65650526f21ed94fe54068bc3c8a06d4f3037d402b76016ef5b4b5  extract.ts
bffa08c07612ea55f114ca9a1ddef3249d34d11e9aabe5e538c8a19ea7ed505b  format.ts
1b50b4b7753552768eb3a299b41f648c16020c4fcc3e17fdf1e1736a45c5ac4a  gate-cli.ts
050b5898792d6a80434344fe25bc94347dc6e274a8d6b2199b77d1f0086d039a  gate.ts
484ef9263319cbed0ea418dce43d74e73096810286d4a3c5afd17f11871a55b9  improve/checks.ts
71f2637376ec9e7209676503865ed9ab7339300db3e9c923ea4c6bae07e93016  improve/config.ts
aa4e21ea7aac46b96f7147bc4469719633fd9a2396a09a92aa4df00342161111  improve/evalset.ts
bea2aa08281e3e02f72cd08684295cd7f476e89f2ce506c864146872fa58e845  improve/gate.ts
b4b67ec9e422c7c092b6e1e1d2b0510e7968d88c84530e4d8e400cf2e106ff0f  improve/judge.ts
6c8c17c0a3c22f23185f4f5a4c6b38069013201bd221b092a7d65abebc960d5d  improve/promote.ts
9231fee68168d8f27b883f84388d6ed22fcdf65e84df9d073c6bbe578e4e26da  improve/proposal.ts
d3c300566cdef2b38641b10b50452390daa1ecc516c02c83e9b6195b2bcf704f  improve/replay.ts
567e6effd5430d9a5bcef4a2ea30f820924e723999c1380986aee373ec27f8ee  improve/run.ts
52110134c763067a4982421568dde186d00ff70b027650044fbefd386aea8f67  improve/skill-block.ts
0b6d78f19deb2c448ce51587f7421d0a062d03808702cc0b99bacff2797b517f  improve/types.ts
2037e7193ddd09dfde280e40c511d294cc8aa9f0f5a6dd2337fef033c5b09a9f  index.ts
7ebaca1e5cd0e53912b646044a11379794f72a3b1fcc2c5ed035e0622fca4c87  lock.ts
b38f477a6b789deae1d8b791bef893bdc5a3976291c8e5798c868c1322395cbf  merge.ts
d6017b5eb46ef26241b7afa9ab63d4e854f18d100a6f0b09c9c5ea210c34a7ff  redact.ts
2d9a9d241c65d75fa57d07181c69667ded206546476e5f9e8f16eb30a9021d75  score.ts
0c75f9686bfb42c8d097cf5224eeb0caa93073ece96cb057e471082c50b2f94d  store.ts
e0474a61745e87b0bb0d7816c1919a0ee24e941f7ed2a59d3cde0504fa8737f4  types.ts
