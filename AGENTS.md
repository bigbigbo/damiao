# Working on damiao

## Monorepo boundaries

Dependencies point from `apps/{daemon,web}` to `packages/{contracts,prompts,testing}`, never back into an app. Do not add app-to-app imports. `@damiao/contracts` has no internal workspace dependencies. `@damiao/testing` is for tests only; never import it from production code or add it as a runtime dependency.

## Frontend: Pragmatic TEA (Thin View)

TanStack Router owns URLs and navigation. TanStack Query owns the server cache; project SSE events into it with pure reducers. Keep interaction state and client workflows in pure TEA slices or XState v5 machines. Represent side effects as data and execute them through Effect services provided by a `Layer`. Keep `.tsx` components declarative (`View(state, dispatch)`); do not put business logic in `useEffect`.

## Effect-TS across the stack

Define shared HTTP and SSE contracts once as Effect `Schema` in `@damiao/contracts`. Derive `Arbitrary` generators from those schemas for property-based tests. Use Effect `Clock` in new domain and runtime logic, not `Date.now()`, `setTimeout`, or `setInterval`, so tests can advance `TestClock` deterministically. Define dependencies for IO, HTTP/SSE transport, and storage with `Context.Service` and provide them through `Layer`. Use Effect `Random` for randomness and `Random.withSeed(...)` for deterministic tests. Tie resource and fiber lifetimes to `Scope` and structured concurrency. Preserve typed error channels with `TaggedError` across boundaries.

## Prompts and module cohesion

Put new and refactored LLM prompts in `@damiao/prompts` with typed parameter schemas and tests that enforce the open-source boundary. Split files by responsibility, not a fixed line count. Avoid sprawling modules that mix concerns; keep UI markup and assets separate from domain and infrastructure logic.

## Verification and open-source hygiene

Before submitting changes, run `pnpm typecheck`, `pnpm verify`, and `pnpm build` from the repository root. Use synthetic fixtures only. Keep private paths, credentials, real user data, and hardcoded personal or company workflows out of the kernel and core. Do not bypass Gitleaks.

For changes to concurrent protocols, update the bounded `test/tla/*.tla.ts` models alongside deterministic regression tests. Cite the production transitions, split actions at interleaving boundaries, and state the bounds and fairness assumptions. Run `pnpm test:tla` (also part of `pnpm verify`); `pnpm test:tla:negative` confirms the checker rejects a known violation. See [the model notes](test/tla/README.md).
