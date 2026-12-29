---
description: 'Rules for the Rust (Tauri) code in src-tauri'
applyTo: 'src-tauri/**'
---

# Rust code

- Run cargo from the repository root folder, so the local cargo configuration applies.
- Run `rustfmt` on the files you changed before running the checks. Running it on `lib.rs` also formats the modules that file declares, so check `git status` afterwards.
- `npm run test:rust` runs all Rust tests with the fast build profile.

## Adding a Tauri command

1. Write the function in a module under `src-tauri/src/commands/` (or the module it belongs to).
2. Add it to the `app_invoke_handler!` list in `src-tauri/src/lib.rs`.
3. Add a typed wrapper in `src/commands/`; nothing else in TypeScript calls `invoke()`.
4. If the background worker calls it, add it to `WORKER_COMMANDS` in `src-tauri/src/worker/dispatch.rs`.
5. Run `npm run check:ipc`, which compares the `invoke()` calls with the registered commands. `src-tauri/src/ipc_tests.rs` tests commands through the real registry.

## Rules

- Every write to project content goes through `write_gate::write` with an author, a reason (for all authors except `user` and `external`) and a base version. Don't write project files with `std::fs` directly. See "The write gate" in `docs/architecture.md`.
- The chat agent has two paths that call `wiki.write_page` in `agent/runtime.rs`: the planner and the agent loop. A new tool field must be added to both.
- A crash in a document parser must not take down the app. Commands that parse files wrap the work in `panic_guard::run_guarded` (or `run_guarded_async`); do the same in new ones.
