# Docs index

`docs/` is the source of truth for system-level and process-level knowledge. "The docs" always
means this directory — not the web. The docs capture gotchas and conventions you cannot derive
from the code or external sources.

| [product.md](product.md) | What Paseo is, who it's for, where it's going |
| [architecture.md](architecture.md) | System design, package layering, WebSocket protocol, agent lifecycle, data flow |
| [agent-lifecycle.md](agent-lifecycle.md) | Agent states, parent/child relationships, archive semantics, tabs vs archive, subagents track |
| [data-model.md](data-model.md) | File-based JSON persistence, Zod schemas, atomic writes, no migrations |
| [glossary.md](glossary.md) | Authoritative terminology — UI label wins, no synonyms |
| [coding-standards.md](coding-standards.md) | Type hygiene, error handling, state design, React patterns, file organization |
| [design.md](design.md) | Design system — tokens, buttons, hierarchy, density, alignment rails, states, what's forbidden |
| [forms.md](forms.md) | Form architecture — non-React form model, form kit, load-state gating; the schedule form is the golden example |
| [hover.md](hover.md) | Hover — the canonical pattern (plain View + onPointerEnter/Leave, separate inner Pressable) and the three ways agents break it |
| [unistyles.md](unistyles.md) | Unistyles gotchas — `useUnistyles()` is forbidden, alternatives in order |
| [floating-panels.md](floating-panels.md) | Anchored popovers — Portal/Modal escape for Android, lifecycle gates, keyboard-shared-value, status-bar offset, the flash |
| [menus.md](menus.md) | The menu engine — popover vs sheet, submenu pages, hover intent, when a decision earns a submenu |
| [keyboard-shortcuts.md](keyboard-shortcuts.md) | Action and keybinding registries, action scopes, overlay covers, plugin actions, key sources, badges, iOS `UIKeyCommand` limits |
| [drag-reorder.md](drag-reorder.md) | Drag to reorder — `DraggableList` and its handle, the scroll view that must host the drag, grip placement, testing on a phone |
| [expo-router.md](expo-router.md) | Expo Router route ownership, startup restore, and native blank-screen gotchas |
| [notifications.md](notifications.md) | Notification tap ownership, native replay and acknowledgement, startup handoff, and payload QA |
| [file-icons.md](file-icons.md) | Material icon theme integration for the file explorer |
| [providers.md](providers.md) | Adding a new agent provider end-to-end |
| [forge-providers.md](forge-providers.md) | Adding a git forge: registry/manifest, drop-in checklist, self-host/GHES, the two facts tiers |
| [custom-providers.md](custom-providers.md) | Custom provider config: Z.AI, Alibaba/Qwen, ACP agents, profiles, custom binaries |
| [native-role-binding.md](native-role-binding.md) | Native Foundation roles, immutable launch contracts, provider capability, and qualification gates |
| [foundation-product.md](foundation-product.md) | Foundation distribution, macOS installer, Control Workspace, WebUI provider credentials |
| [foundation-first-run.md](foundation-first-run.md) | Guided first-run flow for protocol admission, profiles, Lead, Peer, Supervisor, Room, and Council |
| [foundation-doctrine.md](foundation-doctrine.md) | Foundation doctrine, authority model, evidence rules, topology, and product additions |
| [slp-usage.md](slp-usage.md) | Operating guidance for Supervisor, Lead, and Peer |
| [slp-bundled-policy-pack-audit.md](slp-bundled-policy-pack-audit.md) | Source ownership matrix for bundled SLP policy semantics, kernel hooks, compatibility, and parity gates |
| [research/2026-09-06-maestro-slp-implementation-handoff.md](research/2026-09-06-maestro-slp-implementation-handoff.md) | Bằng chứng source G1–G5 của `.57`, tách release, activation readback và bàn giao canary |
| [research/2026-09-07-project-harness-r1-runtime-handoff.md](research/2026-09-07-project-harness-r1-runtime-handoff.md) | R1 durable Project Harness binding, bounded Supervisor notebook authority, focused evidence, and R2/E1 interfaces |
| [research/2026-09-07-project-harness-r2-bootstrap-handoff.md](research/2026-09-07-project-harness-r2-bootstrap-handoff.md) | R2 native Project Harness transaction/RPC/N1 handoff, C3 SOURCE/SCOPED-TEST ACCEPT và ownership boundary |
| [research/2026-09-07-project-harness-e1-evidence-handoff.md](research/2026-09-07-project-harness-e1-evidence-handoff.md) | E1 bounded native episode evidence/report, F4/F5 ACCEPT, 27 tests, server typecheck và targeted lint/format |
| [research/2026-09-07-slp-project-harness-implementation-handoff.md](research/2026-09-07-slp-project-harness-implementation-handoff.md) | H5 Product .58 release prep, exact native continuity recipes, provenance, migration boundaries và handback |
| [research/2026-09-08-project-harness-native-transport-handoff.md](research/2026-09-08-project-harness-native-transport-handoff.md) | izq bằng chứng public WebSocket trước/sau sửa, correction validator boolean của năm response, review tập trung và bàn giao lease |
| [research/2026-09-08-slp-mandatory-resource-read-handoff.md](research/2026-09-08-slp-mandatory-resource-read-handoff.md) | izq admission resource bắt buộc, pinned entryMap, bằng chứng đọc Claude và giới hạn native Read |
| [skill-system.md](skill-system.md) | Paseo workflow skills, Foundation role bundles, admission, triggers, and provider projection |
| [dev-pilot.md](dev-pilot.md) | Controlled macOS dev-pilot install, qualification, stop conditions, rollback, and known limits |
| [plugins.md](plugins.md) | Local plugin manifest, directory source config, RPCs, native surfaces, and attachment sources |
| [website-i18n.md](website-i18n.md) | Website languages: locale URLs, translated Markdown pairs, `{#id}` anchors, Chinese style |
| [relay-endpoint-security.md](relay-endpoint-security.md) | Relay E2EE modes: Noise NK mapping, record framing, negotiation, the `requireProtectedSecurity` flag, close codes |
| [development.md](development.md) | Dev server, build sync gotchas, CLI reference, agent state, Playwright MCP |
| [rpc-namespacing.md](rpc-namespacing.md) | WebSocket RPC naming convention — dotted namespaces and `.request`/`.response` pairs |
| [protocol-compatibility.md](protocol-compatibility.md) | Why app/daemon versions drift, protocol vs feature contract, capability gating, COMPAT tagging |
| [protocol-validation.md](protocol-validation.md) | zod-aot generated inbound WebSocket validation, patched compiler regressions, schema-purity rules |
| [connected-hosts.md](connected-hosts.md) | Daemon-owned host registrations, routed SDK scopes, identity and authority boundaries |
| [mcp-server.md](mcp-server.md) | MCP server for outside clients: `/mcp` on the daemon port, ephemeral tunnel isolation, bearer tokens in SQLite, access presets |
| [permissions.md](permissions.md) | Semantic daemon permissions, principals, credentials, pairing invitations, and Hub authority |
| [terminal-performance.md](terminal-performance.md) | Terminal latency pipeline, coalescing/backpressure invariants, benchmark + perf spec usage |
| [terminal-rendering.md](terminal-rendering.md) | Native terminal view: xterm owns the grid, cluster placement, emoji widths, mixed-direction limits, render regression |
| [terminal-worker.md](terminal-worker.md) | Terminal worker process model, socket/record/secret, protocol-bump rule and draining, the worker's file copy, Windows desktop |
| [timeline-sync.md](timeline-sync.md) | Owned agent history, rewind retirements, live stream vs authoritative fetch, paged catch-up, client replica |
| [agent-stream-performance.md](agent-stream-performance.md) | Assistant text pipeline — coalescing window, paced reveal, why arrival lumps are smoothed at render |
| [running-indicators.md](running-indicators.md) | Loader, status ring, tool-call shimmer — motion policy, compositor loops on web, native-driver clock, why not CSS keyframes |
| [agent-stream-disclosure.md](agent-stream-disclosure.md) | Expand/collapse in the chat timeline — hold contract, native anchor sequence, frame spacing, render-window cost |
| [markdown-renderer.md](markdown-renderer.md) | Shared Markdown engine, the vendored library fork, native selection, links, images and library constraints |
| [native-text-selection.md](native-text-selection.md) | Native diagram grouping, selection boundaries and leading inline image limitations |
| [file-observation.md](file-observation.md) | Recursive watcher ownership, Linux constraints, teardown invariants, and Parcel comparison |
| [testing.md](testing.md) | TDD workflow, determinism, real dependencies over mocks, test organization |
| [qa.md](qa.md) | QA evidence bar for pull requests — platform matrix, version drift, performance, UI proof |
| [mobile-testing.md](mobile-testing.md) | Maestro and mobile test workflows |
| [mobile-panels.md](mobile-panels.md) | Compact left/center/right panel ownership, worklet motion, gesture revisions, and Fabric constraints |
| [explorer-sidebar.md](explorer-sidebar.md) | Explorer navigation dock, ordinary side-pane hosts, placement preferences, and lifecycle |
| [platform-gating.md](platform-gating.md) | Platform gates — the four gates, decision matrix, Metro file-extension and Electron-module rules |
| [ad-hoc-daemon-testing.md](ad-hoc-daemon-testing.md) | Isolated in-process daemon test harness |
| [browser-capture-harness.md](browser-capture-harness.md) | Real-Electron browser screenshot harness and compositor-surface gotcha |
| [android.md](android.md) | App variants, local/cloud builds, EAS workflows |
| [docker.md](docker.md) | Running the daemon and bundled web UI in Docker, volumes, agent images, security |
| [release.md](release.md) | Release playbook, draft releases, completion checklist |
| [research/upstream-v0.5.0-stable-integration-2026-08-24.md](research/upstream-v0.5.0-stable-integration-2026-08-24.md) | Stable-only upstream integration source, resolution policy, exclusions, and acceptance gates |
| [research/upstream-v0.6.0-stable-integration-2026-08-25.md](research/upstream-v0.6.0-stable-integration-2026-08-25.md) | Stable v0.6.0 source boundary, component decisions, semantic ownership, and acceptance gates |
| [terminal-activity.md](terminal-activity.md) | Terminal activity indicators — source-agnostic tracker, agent hook reporting, adding a new hook provider |
| [SECURITY.md](../SECURITY.md) | Relay threat model, E2E encryption, DNS rebinding, agent auth |
| [public-docs/hub/security.md](../public-docs/hub/security.md) | Public Hub guide — trust boundaries, untrusted triggers, provider controls, and output authority |
