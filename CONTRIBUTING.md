# Contributing to Damiao

Use [GitHub Issues](https://github.com/bigbigbo/damiao/issues) for bugs, questions and feature ideas. Search existing discussions first. For a bug, give steps that work with a clean state directory and describe what you expected and what happened. For a larger change, discuss a concrete use case before writing code. Report vulnerabilities privately using [SECURITY.md](SECURITY.md).

## Run locally

Use macOS, Node.js 24 or later and pnpm 10.34.3. Create a topic branch from `main`. From the repository root, run `pnpm install --frozen-lockfile`.

For manual testing, use an empty private directory outside the checkout. In the first terminal, run the following commands.

```sh
export DAMIAO_DIR="$(mktemp -d)"
echo "$DAMIAO_DIR"
pnpm start
```

In the second terminal, set `DAMIAO_DIR` to that same absolute path, run `pnpm dev:web` and open `http://127.0.0.1:5173`. Pi keeps credentials and provider settings separately. To test with an isolated Pi profile, set `PI_CODING_AGENT_DIR` in the daemon terminal before starting it. See the [model setup instructions](README.md#quick-start) for chat.

## Make the change

- Keep shared protocol schemas in `packages/contracts` and use them on both sides of the HTTP and SSE boundary.
- Keep persistence, inference and tool execution in `apps/daemon`. In `apps/web`, use TanStack Query for server data and XState for interaction and connection state. See [AGENTS.md](AGENTS.md) for dependency and architecture rules.
- For a bug fix, reproduce the failure and cover it with a targeted regression test. For a UI change, check the affected interaction in the browser and include a sanitized example in the pull request.
- Use synthetic fixtures with reserved example domains. Keep local state, credentials, private paths, customer data, captured sessions and generated builds out of commits. Do not suppress secret scanner findings to make a test pass.

## Before a pull request

Run all three checks from the root.

```sh
pnpm typecheck
pnpm verify
pnpm build
```

CI also scans files and Git history with Gitleaks. Review the staged diff and the commits in your branch. Link the issue if applicable, explain the user-visible result, list checks run and call out changes to stored data, outbound requests or execution privileges. Contributions to project code use the [MIT license](LICENSE). Preserve third-party notices and provide the source and license of any new assets.
