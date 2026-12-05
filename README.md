# NovaLead MCP

An MCP server for setting up NovaLead chat widgets and custom client chat integrations. This repository is a development preview. The local demo uses synthetic data and fixture URLs under `example.invalid`.

## Try the demo

Use Node.js 24 and pnpm 9.15.4.

```sh
pnpm install --frozen-lockfile
pnpm test
export NOVALEAD_MCP_DEMO_TOKEN="$(openssl rand -hex 24)"
pnpm demo
```

The demo binds to `http://127.0.0.1:3188/mcp`. In an MCP client that supports HTTP bearer tokens, connect to that URL using the token above. In Codex, put the environment variable name in the server configuration.

```toml
[mcp_servers.novalead-demo]
url = "http://127.0.0.1:3188/mcp"
bearer_token_env_var = "NOVALEAD_MCP_DEMO_TOKEN"
```

The demo stores drafts in memory. It does not publish to NovaLead, visit a website, generate AI answers, or deliver messages to customers. The installation check reports which facts the demo could establish.

## Tools

| Tool                        | Purpose                                            | Scope            |
| --------------------------- | -------------------------------------------------- | ---------------- |
| `get_workspace_context`     | Read the authorized business and its installations | `widget:read`    |
| `prepare_widget_launch`     | Create a launch draft                              | `widget:prepare` |
| `get_widget_launch_status`  | Check an operation and its next action             | `widget:read`    |
| `test_widget_launch`        | Request an isolated test of a draft revision       | `widget:test`    |
| `apply_widget_launch`       | Request publication of the exact approved revision | `widget:publish` |
| `get_widget_installation`   | Get a loader URL or custom chat connection details | `widget:read`    |
| `check_widget_installation` | Read evidence for an installation on a page        | `widget:test`    |

Visitor messages use Chat API and Socket.IO. See the [standalone browser example and server-side session examples](examples/chat-api/README.md).

## Hosted integration

The hosted entry point reads the selected workspace, published widgets, and enabled Chat API installations. For a custom chat, call `get_widget_installation` with the widget ID from `get_workspace_context` and `mode: "custom_chat"`. The response contains the public installation ID, address, supported visitor mode, and settings revision. The NovaLead account owner can opt in to `widget:prepare`, which enables `prepare_widget_design` and `get_widget_design_status`. A proposal contains a title, greeting or primary color for an existing widget. The owner opens the returned link, reviews the before and after values, and publishes the exact change in NovaLead. The agent can check the resulting revision. Owners can revoke access on the [MCP connections page](https://novalead.ru/developers/mcp). The official endpoint is in development.

| Setting                           | Purpose                                                           |
| --------------------------------- | ----------------------------------------------------------------- |
| `MCP_RESOURCE_URL`                | Canonical HTTPS MCP endpoint, including its path                  |
| `MCP_OAUTH_ISSUER`                | OAuth issuer URI                                                  |
| `MCP_OAUTH_INTROSPECTION_URL`     | HTTPS endpoint on the OAuth issuer origin                         |
| `MCP_OAUTH_INTROSPECTION_BASIC`   | Base64-encoded confidential client credentials for introspection  |
| `MCP_NOVALEAD_BRIDGE_URL`         | HTTPS endpoint of the private NovaLead bridge                     |
| `MCP_NOVALEAD_BRIDGE_SIGNING_KEY` | Base64url-encoded 32-byte service key provisioned by the operator |
| `HOST`, `PORT`                    | Bind address and port, defaulting to loopback and 3188            |

See the service and issuer settings in the [hosted bridge contract](docs/bridge.md). Build the hosted image with `docker build -t novalead-mcp:0.1.0-alpha.0 .`. The image runs the MCP service by default. Run the same image with `node dist/issuer-main.js` for the issuer.

## License

[Apache License 2.0](LICENSE).
