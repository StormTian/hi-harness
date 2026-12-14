# Project file layout

Choose the app or package that owns the behavior, then keep files that change together in the same feature directory. Someone changing the chat timeline should find its implementation and unit test beside the chat view. The directories below show where to find the desktop renderer, Runtime wiring and tests in the repository.

## Choose a top-level directory

| Change                                   | Location                         | Example                                                                                                                                                               |
| ---------------------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Startup, wiring and user interaction     | `apps/`                          | Desktop UI belongs in `desktop`, service wiring in `runtime-service`, and the local protocol debugger in `apps/website`.                                              |
| Product rules and reusable interfaces    | `packages/`                      | Goal state belongs in `goals`, product file operations in `fs`, and product prompts in `prompts`. Use `package.json#exports` across packages.                         |
| Replaceable integrations                 | `plugins/`                       | Group by plugin kind and implementation, as in `channels/feishu`. Harness executors follow the existing `packages/harness-driver-*` and independent Adapter contract. |
| Distribution selection and local startup | `distributions/`                 | `public` selects plugins and distribution assets, `local-host` manages local processes, and the root `distribution.json` selects the distribution.                    |
| Cross-module behavior tests              | `tests/`                         | Group by workflow or system boundary. Keep shared test support in `tests/support/`.                                                                                   |
| Documentation and public site            | `docs/`, `website/`              | Guides live in `docs/`, Simplified Chinese counterparts in `docs/zh/`, and the public site builder in the root `website/`.                                            |
| Development, build and release tooling   | `scripts/`, `.github/workflows/` | Build scripts live in `scripts/build/`. CI calls project commands. Root `config/` holds shared configuration such as the desktop embedding runtime manifests.         |

Within a package, read its README and exports, then its `src/api.ts` if present, implementation and tests. Preserve public entry points, exported subpaths and dependency direction during a move. Consider a new workspace package when a caller needs an independently consumable interface.

## Desktop renderer layout

The tree shows representative files. Under `pages/`, name each subdirectory after its product page. Keep page-specific components, state modules, workers, stylesheets and unit tests beside that page.

```text
apps/desktop/src/renderer/
├── main.tsx                         # Loaded by index.html
├── assets.d.ts
├── app/                             # Window composition, navigation and layout
│   ├── App.tsx
│   └── styles.css
├── pages/
│   ├── chat/
│   │   ├── chat.tsx
│   │   ├── chat-timeline.ts
│   │   ├── chat-timeline.unit.test.ts
│   │   └── chat-messages.css
│   ├── goals/                       # goal-page.tsx, goal-task-editor.tsx
│   ├── memory/                      # memory-page.tsx, memory-graph-layout.ts
│   ├── pets/                        # pets.tsx, pet-preview.tsx, pets.css
│   ├── onboarding/                  # onboarding.tsx, onboarding-state.ts
│   └── settings/                    # settings.tsx, settings-navigation.css
├── host/                            # desktop-bridge.ts, native-sync.ts
├── i18n/                            # locale.ts, locale-messages.ts and tests
└── ui/                              # Shared ui-select.tsx and hover-popover.tsx
```

The app composes pages. Settings navigation opens memory settings, while `pages/memory/` owns the panel and its memory-specific logic. Likewise, the pets feature owns the avatar displayed on several pages. Call another feature through its existing entry point. Move a domain-independent control into `ui/` once several features use it. The `host/` directory owns browser-to-native communication. Platform implementations live in `native/` and `native-windows/`.

## Runtime, packages and tests

- **Runtime wiring.** Keep `apps/runtime-service/src/main.ts` as the process entry and `bootstrap/application.ts` as the composition entry. Find memory reads and context wiring in `bootstrap/memory/` and goal workspace and tool binding in `bootstrap/goals/`. The `events/`, `decisions/`, `conversations/` and `schedules/` subdirectories hold the corresponding wiring. Memory retrieval algorithms and goal rules belong in `packages/memory` and `packages/goals`, respectively.
- **Package internals.** Use a flat `src/` for a small package. Create a subdirectory when a responsibility has a distinct entry and several related files, as in `packages/storage/src/sqlite/migrations/`. Ordered collections such as migrations and templates can stay flat. File counts help locate crowded directories. Use ownership and callers to decide where to split them.
- **Test placement.** Colocate renderer unit tests with their subject. Keep package tests in the owning package's `tests/`. Group cross-package cases by behavior, as in `tests/scheduler/schedule-delivery-recovery.integration.test.mjs`. Preserve the layer suffix and check paths to Swift and C# test programs and fixtures when moving platform tests.

## Verify directory changes

1. Move the implementation, styles and unit tests for one responsibility together and update its callers. For example, pet previews, playback, styles and their tests live in `pages/pets/`.
2. When moving cross-feature entry points, check Vite's distribution overrides for `locale.ts` and `desktop-presentation.tsx` and the exact `plugin-ui.tsx` path in `check-workspace.mjs`. Check development acceptance pages, dynamic imports, worker URLs and CSS load order. Preserve semantic message keys.
3. Move Runtime wiring and root tests in separate batches by responsibility. Update CI commands and test resource references in the batch that moves their targets. The Windows job invokes `tests/desktop/windows-runtime.platform.test.mjs` directly.
4. Compare discovered tests before and after each move and check their execution results. Run `pnpm check`, affected tests and affected builds. For desktop changes, run `pnpm --filter @hi-harness/desktop build:web` and exercise the affected native app entry in both languages with an isolated account. Check interactions and styling. Require `pnpm check:full` on the merge candidate and the Windows CI result for Windows host changes.
