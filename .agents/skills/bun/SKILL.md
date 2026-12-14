---
name: bun
description: Use Bun runtime, workspaces, bun:sqlite, bun test, Bun.spawn, and bun build --compile for TypeScript CLI and MCP server development.
---

# Bun Runtime & Tooling

## Workspaces & Dependencies
- Use `bun install` at the workspace root (`"workspaces": ["packages/*"]`).
- Reference sibling workspace packages with `"workspace:*"`.
- Run scripts with `bun run <script>` or execute TypeScript directly with `bun run path/to/file.ts`.

## SQLite (`bun:sqlite`)
- Import `Database` directly from `"bun:sqlite"` — no native addon compilation needed.
- Always enable WAL mode and foreign keys on persistent databases:
  ```ts
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  ```
- Use parameterized queries (`db.query(...).get(...)` / `.all(...)` / `.run(...)`) everywhere; never interpolate untrusted input into SQL strings.
- Use `":memory:"` for isolated unit tests and close databases cleanly in `afterEach`/`finally`.

## Subprocesses (`Bun.spawn`)
- Pass argv as an array (`Bun.spawn(["git", "status"])`) rather than shell strings to avoid command injection.
- Read `stdout` and `stderr` concurrently with `Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])` so large outputs never deadlock pipe buffers.

## Testing (`bun:test`)
- Use `describe`, `test`, `expect`, `beforeEach`, `afterEach` from `"bun:test"`.
- Run all workspace tests with `bun test`.

## Single-Binary Compilation (`bun build --compile`)
- Compile CLI and MCP entrypoints into standalone executables:
  ```bash
  bun build --compile packages/cli/src/index.ts --outfile dist/farcast
  bun build --compile packages/mcp/src/index.ts --outfile dist/farcast-mcp
  ```
- Avoid dynamic `require()` of arbitrary paths; use static ES imports so the bundler resolves everything into the binary cleanly.
