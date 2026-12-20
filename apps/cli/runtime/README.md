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
Make sure your client can find `npx` from your Node.js installation.

On the computer running your client, run `npx -y @gonive/mcp login`. Follow the
approval link and enter the pairing code from your terminal. Then run
`npx -y @gonive/mcp join` and approve the device in an open vault. Follow the
linking instructions in your Nive vault for your current setup step.

Run `npx -y @gonive/mcp --help` to see the available commands. Where help shows
`nive`, use `npx -y @gonive/mcp` or the `nive` executable from a global install.
The default web origin is `https://vault.gonive.com`. Set `NIVE_WEB_ORIGIN` to use
a different origin. The CLI and MCP share the same local runtime directory
(`~/.nive-runtime` by default, configurable with `NIVE_RUNTIME_DIR`).
