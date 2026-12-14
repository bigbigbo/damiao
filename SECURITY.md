# Security policy

## Report a vulnerability

Email **zxb141242@gmail.com** privately. If GitHub shows **Report a vulnerability** under the repository's Security tab, you can also use that private form. Keep suspected security issues out of public issues, discussions and pull requests.

Include the commit, macOS and Node versions, affected component, access mode, minimum steps to reproduce and likely impact. Use fictional messages and a clean test account. Remove credentials, personal paths, hostnames and identifiers. Keep databases, session files, full logs and terminal captures private.

For ordinary bugs, questions and suggestions, use [GitHub Issues](https://github.com/bigbigbo/damiao/issues).

## Trust boundaries

| Boundary | What access means |
| --- | --- |
| Web and daemon | The local daemon accepts a bearer token for its API. Anyone holding the token can act through the assistant. The browser stores credentials per origin. Use trusted devices, a private network, TLS and a dedicated origin. Keep the daemon on loopback. |
| Pi and the host | Main chat can read and write files and run Bash with your OS account permissions. The state directory sets a working location. Tools can reach other paths your account can access. Review skills and instructions as code. |
| Models and connectors | Messages, memory, file excerpts and tool results can go to the chosen model provider. Enabled connectors and sensors can fetch remote data. Treat retrieved content as untrusted. Cloud integrations such as Composio process authorization and tool traffic. |
| MCP | A stdio server launches a local process under your account. Remote servers receive requests and configured headers. Check commands, environment, endpoints and tool permissions before enabling them. |
| Mini-Apps | An iframe sandbox and content security policy limit the UI. A separate Node process has a reduced environment and file permissions, with host calls checked against the manifest. Use reviewed code. These controls provide limited isolation. |
| Herdr | Each worker uses its own CLI, credentials, filesystem access and approval settings. Terminal output can contain secrets. Review the workspace and CLI policy before dispatch. |

Protect the entire Agent Home and Pi configuration, including backups. If a daemon token is exposed, stop the daemon, remove the compromised token file, restart the daemon to generate a fresh token and sign in again on trusted devices. Revoke any exposed provider or connector credentials at their source.
