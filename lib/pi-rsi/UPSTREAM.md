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
- Patches: 3

## Local patches

Each patch is a unified diff against the upstream file. Keep it small enough
to replay on the next pi release; fork-only behavior belongs in `lib/rsi-*.ts`.

- `patches/extension.ts.patch` - Redacts `trigger`/`action`/`evidence`/`bounds`/`tags` before `rsi_remember` and `/rsi-remember` write, and adds the `rsi_recall` tool. Intended for upstream sync.
- `patches/improve/replay.ts.patch` - Types the replay environment as `NodeJS.ProcessEnv` for `@types/node` 25. Runtime behavior is unchanged.
- `patches/improve/evalset.ts.patch` - Exports `validateTask` so fork glue (`lib/rsi-eval-ingest.ts`) can re-validate a solidified eval case through the same path the pipeline uses. Intended for upstream sync.

## SHA-256

ddaccd1b702154369940e8bd217b1d12a106a29de2d3b4511f137e4678683cf6  attribution.ts
c15abd59d70240274bdb22f1923679f3ff6c2b02c1b1a9df2a355397f9d00bda  config.ts
da51359e2d1c4183b6d94f644b26a07b4bf8524c159980f9d8ebfa730f0d29d5  consolidate.ts
55fefde4af78568febf08a7a9ce3c9e287b6ed193006d8e6cb8e0627bc879e15  credit.ts
0363984ab4ed3f1d978ae69439fc6b2ec6c6e05b95dbc8a3b682edbdd78811ef  episode.ts
b955c41c4eed26ec0dcbecde7496ebef3220b5b9ec97f35300a1dcfd4f318e75  extension.ts
7065426c74e199cd6927ef9a510870c18469432a1f2d2748ecc7fb23d9b756b6  extract.ts
bffa08c07612ea55f114ca9a1ddef3249d34d11e9aabe5e538c8a19ea7ed505b  format.ts
1b50b4b7753552768eb3a299b41f648c16020c4fcc3e17fdf1e1736a45c5ac4a  gate-cli.ts
749db1c40a020ff73cad673670b4a0d0337ce28cfba5aec45de0f6765003d1bb  gate.ts
484ef9263319cbed0ea418dce43d74e73096810286d4a3c5afd17f11871a55b9  improve/checks.ts
71f2637376ec9e7209676503865ed9ab7339300db3e9c923ea4c6bae07e93016  improve/config.ts
a72d053263dad0dd69e19a41cd57585658275e58cef8ab7b427a23566054db6b  improve/evalset.ts
c3136fcdc246c62f586a2d98cfed7baa25fb8d3f9c2e9c376a0a53328955e711  improve/gate.ts
b4b67ec9e422c7c092b6e1e1d2b0510e7968d88c84530e4d8e400cf2e106ff0f  improve/judge.ts
6c8c17c0a3c22f23185f4f5a4c6b38069013201bd221b092a7d65abebc960d5d  improve/promote.ts
d0c5adf48c8df44056cc27d48a82540259dce69f4c0f031619cd3a44ae6e7330  improve/proposal.ts
d3c300566cdef2b38641b10b50452390daa1ecc516c02c83e9b6195b2bcf704f  improve/replay.ts
291e7814f348b1aa397f9654e31ab2f3450ad87d3be469db46935e1da3c5fc9a  improve/run.ts
27a803f342bc93e879f83b62f59253d769a172704436d42416912d7cd507dcfb  improve/skill-block.ts
a48c052e6ae0e3ead28f4da383cf242e0eca7e61eb496d38c80337d283bbbef0  improve/types.ts
2037e7193ddd09dfde280e40c511d294cc8aa9f0f5a6dd2337fef033c5b09a9f  index.ts
06d11d2224449ec1d697faff42e258e6f38e998d62d46423dd8cccae4c25b53a  lock.ts
df5bf6312201eb21d62f6b3f5272fbb60b0c18508271f0d3597d7ce123fa2937  merge.ts
d6017b5eb46ef26241b7afa9ab63d4e854f18d100a6f0b09c9c5ea210c34a7ff  redact.ts
89ad3630053415503c1a062df38a6db44bba5aa4899e4d2b10a3358c262d9ef9  score.ts
4d7da0a4dec835b855016ac99820102e26eb64a4af6c714f8b3e7201ab4ab4c9  store.ts
3263d63cd824e3f18d37107e97475380f2377e1b6418c4d1d47c06b902817966  types.ts
