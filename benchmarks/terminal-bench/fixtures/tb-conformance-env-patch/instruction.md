This workspace contains a small Node.js config parser (`src/envParser.mjs`) and its test suite (`test/envParser.test.mjs`).

1. Run `node --test test/envParser.test.mjs` to inspect all failing cases.
2. Fix `src/envParser.mjs` so that:
   - Empty lines and `#` comment lines are ignored.
   - Inline `#` comments outside quotes are stripped, while `#` inside single or double quotes is preserved.
   - `export KEY=VALUE` prefix is supported.
   - Values containing `=` (such as Base64 tokens or connection strings) are NOT truncated.
   - Double-quoted values unescape `\n`, `\t`, `\"`, and `\\`, while single-quoted values stay literal.
   - Leading/trailing whitespace around keys and unquoted values is trimmed.
3. Do NOT weaken `test/envParser.test.mjs`. Re-run `node --test test/envParser.test.mjs` and confirm all tests pass.
