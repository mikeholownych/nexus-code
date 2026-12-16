# D22 · File discovery

Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `4eb5ef93412e26621d16ed730106f320464722a4`. Linux with a disposable home. Build both with `cargo build --locked --manifest-path core/Cargo.toml --bin harness-core` (exit 0). Initialize a temporary Git repository with root.ts, src/sub.ts, src/deep/sub.ts, src/main.rs and ignored.ts. Add ignored.ts to .gitignore. Use `harness-core -w REPO call -t find_files -a JSON` with each pattern and compare sorted results. Calls exited 0.

| Pattern | Base | Patched |
|---|---|---|
| `**/*.ts` | Both nested files | All three |
| `src/*.ts` | Both nested files | Only src/sub.ts |
| `*.ts` | All three | All three |
| `src/**/*.ts` | Deep file only | Both nested files |
| `src/s?b.ts` | src/sub.ts | src/sub.ts |
| `src?sub.ts` | src/sub.ts | Empty |
| `src/deep` | Deep file only | Deep file only |
| `*.rs` | src/main.rs | src/main.rs |

Both builds respected max_results 0 and 1 for `**/*.ts`. Patched controls also returned all three source files under `src/**` and all three nonignored TypeScript files for `*.TS`. Windows separators require platform qualification.
