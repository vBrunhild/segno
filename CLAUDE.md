Default to using Bun instead of Node.js.

- Use `bun <file>` instead of `node <file>` or `ts-node <file>`
- Use `bun test` instead of `jest` or `vitest`
- Use `bun run check` instead of `tsc --noEmit`
- Use `bun build <file.html|file.ts|file.css>` instead of `webpack` or `esbuild`
- Use `bun install` instead of `npm install` or `yarn install` or `pnpm install`
- Use `bun run <script>` instead of `npm run <script>` or `yarn run <script>` or `pnpm run <script>`
- Use `bunx <package> <command>` instead of `npx <package> <command>`
- Bun automatically loads .env, so don't use dotenv.

## APIs

- `bun:sqlite` for SQLite. Don't use `better-sqlite3`.
- `Bun.redis` for Redis. Don't use `ioredis`.
- `WebSocket` is built-in. Don't use `ws`.
- Prefer `Bun.file` over `node:fs`'s readFile/writeFile
- Bun.$`ls` instead of execa.

## Testing

Use `bun test` to run tests.

```ts#index.test.ts
import { test, expect } from "bun:test";

test("hello world", () => {
  expect(1).toBe(1);
});
```

## Code style

Read `docs/coding.md` before you write or review code in `src/`.

## Checks

Vite+ formats, lints and type checks. Its settings are in `vite.config.ts`.

- `bun run check` checks the project. A warning fails it.
- `bun run fix` formats the code and applies safe lint fixes.
- `nix build .#checks.x86_64-linux.vm` tests Segno with the real `segno-vmd` in a NixOS VM. Run it after a change in `src/vm/` or `src/process-worker.ts`. After a change in `segno-vmd`, run `nix flake update segno-vmd` first.

`bun install` runs `effect-tsgo patch`, which adds the Effect rules to the linter. If the Effect rules are missing, run `bun install` again.

Do not use `vp test` or `vp build`. Tests use `bun test`, and bundles use `Bun.build`.

For more information, read the Bun API docs in `node_modules/bun-types/docs/**.mdx`.
