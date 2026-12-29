# Nive MCP

Use your Nive vault from an MCP client on your computer. The MCP server runs
locally over stdio. Install Node.js 24 or later before using these commands.

```sh
claude mcp add nive -- npx -y @gonive/mcp
codex mcp add nive -- npx -y @gonive/mcp
```

For other clients that use an `mcpServers` configuration, add this entry and
restart your client.

```json
{ "mcpServers": { "nive": { "command": "npx", "args": ["-y", "@gonive/mcp"] } } }
```

In Claude Desktop, open Settings → Developer → Edit Config to add the entry.
Make sure your client can find `npx` from your Node.js installation. If you
install Nive from an MCPB bundle, Claude Desktop supplies Node. Use a Claude
Desktop version with Node 24 or later.

The Windows runtime uses an authenticated named pipe and stores its private
connection identity in `%LOCALAPPDATA%\Nive\runtime`. Use a dedicated directory
below Local AppData if you override it with `NIVE_RUNTIME_DIR`. macOS and Linux
use an authenticated Unix socket. If you upgrade from a version without local
IPC authentication, stop the old agent and restart your CLI and MCP client.

On the computer running your client, run `npx -y @gonive/mcp login`. Follow the
approval link and enter the pairing code from your terminal. Then run
`npx -y @gonive/mcp join` and approve the device in an open vault. Follow the
linking instructions in your Nive vault for your current setup step.

Run `npx -y @gonive/mcp --help` to see the available commands. Where help shows
`nive`, use `npx -y @gonive/mcp` or the `nive` executable from a global install.
The default web origin is `https://vault.gonive.com`. Set `NIVE_WEB_ORIGIN` to use
a different origin. The CLI and MCP share the same local runtime directory
(`~/.nive-runtime` by default on macOS and Linux, configurable with `NIVE_RUNTIME_DIR`).

For help, email [hi@gonive.com](mailto:hi@gonive.com).
