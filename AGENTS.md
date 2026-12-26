# Jelly Party agent guide

Jelly Party is a deliberately small browser extension: create a temporary watch party, share a link, chat, and synchronize play, pause, and seek. The product and acceptance criteria live in [the Jelly Party 2.0 spec](.scratch/jelly-party/spec.md). Keep the implementation simpler than the existing prototype wherever possible.

## Non-negotiables

- Be pragmatic. Do not introduce frameworks, abstraction layers, compatibility systems, or infrastructure unless the spec requires them now.
- Preserve user-visible behavior from the old extension, not its internal architecture.
- The extension UI belongs in Chrome/Edge side panels and the Firefox sidebar. Page scripts only find/control video and communicate through extension runtime messaging.
- Production uses the endpoints resolved from `config/urls.ts` (`https://jelly-party.com`, `https://join.jelly-party.com/join`, and `wss://meet.jelly-party.com` by default). Do not implement compatibility with the old extension or backend.
- A peer has a display name and emoji. Do not add avatars.
- Use TypeScript, Svelte, and UnoCSS. Prefer browser APIs and small local modules over dependencies.
- Extension store releases are costly. Prefer server fixes that preserve the behavior and message formats of installed clients. Put adjustable limits and policy on the server where practical; do not require a client update for a server repair.
- When a client change is necessary, test recovery from interrupted connections, navigation, and player replacement before shipping. Batch non-urgent client fixes into deliberate store releases; do not defer a serious client defect just to avoid a release.

## Tooling

- Enter the Nix development environment through the configured nix-direnv setup (`direnv allow` once). Nix supplies Playwright browsers.
- Use `vp` for Node.js, dependency management, formatting, linting, type-checking, tests, builds, and tasks. Never invoke `node`, `npm`, `npx`, `pnpm`, `vite`, or `vitest` directly.
- Use `vp install`, `vp dev`, `vp check`, `vp test --run`, and `vp build` for built-in workflows.
- `vp install` generates SvelteKit's website types and configuration before static checks. If generated files are removed, restore them with `vp run jelly-party-website#prepare`; the website tsconfig extends `$app/tsconfig`.
- Inspect project workflows with `vp run` and invoke them with `vp run <task>`. Add cross-package workflows to Vite Task in `vite.config.ts`; do not add another task runner.
- Use `vp node` for a Node.js script from the shell and `vp exec node` inside a Vite Task.
- Vite+ owns formatting, linting, type-checking, Vitest, builds, and tasks. Do not add Biome, ESLint, Prettier, or `just`.
- Keep `@playwright/test` at the version of `playwright-driver` in the pinned nixpkgs; a newer package looks for browser builds the flake does not provide. Update `flake.lock` first.
- Stay on TypeScript 6 until SvelteKit supports TypeScript 7. Its config sync reads `ts.sys`, which the native compiler does not expose, so the website dev server fails to start.
- `pnpm audit` reports a low-severity [deepmerge advisory](https://github.com/advisories/GHSA-gcqx-w48m-w2h4) through the Svelte Vite plugin. No patched release exists; update through the plugin when one does.

## Deployment

- All work happens on `main`. Do not create feature branches or pull requests: commit to `main` and push it.
- Deployments are done live from a developer machine with the project-local `cf` CLI, through the Vite Task that wraps it (`vp run deploy`). There is no CI pipeline: nothing builds, tests, or deploys on push. There is no staging environment; production is the only deployment target.
- Validation is therefore entirely local: run the checks, tests, and builds below yourself before deploying, and treat a successful deploy as the last step of that same local pass.
- Follow [docs/releasing.md](docs/releasing.md) for extension release validation, the Downloads handoff, and manual uploads to the existing store listings. Preparing archives does not publish them.

## Validation

- Prefer one high-value Playwright flow over many brittle tests: create, share, join, chat, play, pause, and seek with two peers.
- Use Vitest for meaningful pure logic only, especially protocol validation, magic-link parsing, and playback synchronization behavior.
- Keep sharing the seek a looping video makes when it starts over. A guest whose own video does not loop depends on it to follow the leader.
- The receiver reports `video-missing` only when it has no controllable video, and `failed` when the player did not do what was asked. Keep the two apart; the dashboard's blocked and failed counts rely on it.
- Before handing off changes, run `vp check`, `vp test --run`, the Playwright E2E task, and the relevant Vite Task build.
- Extension build work is not complete until deterministic Chrome, Edge, and Firefox store archives are produced and their manifests are validated.

<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Built-in Commands vs Scripts

`vp <name>` runs a built-in command. `vp run <name>` runs a `package.json` script or a `vite.config.ts` task. Scripts cannot overwrite built-ins, so `vp dev` and `vp run dev` may do different things. Check `package.json` and `vite.config.ts` first, and run `vp run <name>` when the project defines a script or task with that name.

## Imports

Import `defineConfig` from `vite-plus` in `vite.config.ts`. Import test APIs from `vite-plus/test`, for example `import { describe, expect, it } from 'vite-plus/test'`, not from `vitest`. A single `vite-plus` install provides them.

## Running Scripts

Run TypeScript and JavaScript files with `vpx <file>`, for example `vpx ./scripts/seed.ts --dry-run`. It handles enums, decorators, JSX, and tsconfig `paths`, so do not add `tsx` or `ts-node` to run scripts. `vpx --watch <file>` reruns the file when a file it uses changes, in place of `tsx watch`. `vp node <file>` runs plain Node.js.

## Tool Versions

Run `vp toolchain` to show versions and relationships in the active Vite+
release. Add a tool name to select part of the graph. For example, run
`vp toolchain vite`. Use `--global` to ignore the local `vite-plus` package. Use
`vp why <package>` to show the package-manager dependency graph.

## Review Checklist

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Run `vp check` and `vp test` to format, lint, type check and test changes.
- [ ] Check if there are `vite.config.ts` tasks or `package.json` scripts necessary for validation, run via `vp run <script>`.
- [ ] If setup, runtime, or package-manager behavior looks wrong, run `vp env doctor` and include its output when asking for help.

<!--VITE PLUS END-->

## Local specifications

Specs live at `.scratch/<feature>/spec.md`; implementation tickets, when genuinely useful, live at `.scratch/<feature>/issues/`. Keep the spec authoritative and avoid duplicating its decisions into extra planning documents.

## Cloudflare tooling

- Production HTTPS redirects use the zone's Always Use HTTPS setting. Static assets bypass the Worker, so a redirect in the fetch handler alone is insufficient. `vp run smoke:production` verifies the redirects as well as the application endpoints.
- `packages/jelly-party-server/cloudflare.config.ts` owns deployment bindings, domains, and Durable Object exports. Preserve Worker names, D1 IDs, and the three existing SQLite Durable Object classes.
- The pinned Cloudflare Vite plugin builds and serves the Worker through `vp`. Use the existing Vite Tasks: cf's framework detection inside this workspace can select `npx` instead of the pinned Vite+ runtime. Deploy the validated build with `cf deploy --prebuilt --mode production` from the server package.
- `check:wrangler` retains its established name and generates cf binding types. The install preparation also runs it; rerun it after changing bindings.
- Remote D1 migrations use cf with the existing database UUID and `--dir migrations`; cf defaults to remote. Local D1 migrations scope `CHOKIDAR_USEPOLLING=1` to that command to avoid lingering native registry watchers. Preserve the existing migration table and `--local --persist-to .wrangler/state`.
- If remote D1 reports error 7403 despite the correct account, run `vp exec cf auth whoami` to check and refresh saved OAuth, then retry once before changing accounts or credentials.
- The server Vite config explicitly keeps local D1 and Durable Object data in the root `.wrangler/state` and reads root `.dev.vars*` through `envDir`. Do not switch to the plugin's default `.cloudflare/state` directory; existing development data would appear lost.
- `wrangler.jsonc` is only for `@cloudflare/vitest-plugin`, whose internal Wrangler dependency remains. Keep its test bindings in sync with the cf configuration; deployment uses `cloudflare.config.ts`.
- When changing playback reports, run `EXPLAIN QUERY PLAN` for each command lookup. Include the nonempty `command_id` predicate on the looked-up alias so D1 can use the partial `events_command` index. Repeated date-range searches inside the result query can exhaust D1 CPU.
- Send relay events through the `OperationalLog` loopback entry point. That keeps invite URLs and Party object IDs out of the log context. Leave automatic invocation logs and traces disabled. Use `Server-Timing` on the protected dashboard API to distinguish report execution time from navigation and Access latency.
