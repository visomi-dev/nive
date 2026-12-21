import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import packageJson from '../package.json' with { type: 'json' };

import { startMcpApp } from './mcp-app-view';

const mimeType = 'text/html;profile=mcp-app';
const resources = [
  { tool: 'nive_summary', view: 'summary', name: 'Monthly summary', uri: 'ui://nive/monthly-summary' },
  { tool: 'nive_prepare_import', view: 'import', name: 'Import review', uri: 'ui://nive/import-review' },
  { tool: 'nive_household_status', view: 'household', name: 'Household vault', uri: 'ui://nive/household-status' },
] as const;

const metadata = {
  mimeType,
  _meta: { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] } } },
};

export function mcpAppToolMetadata(tool: string) {
  const resource = resources.find((entry) => entry.tool === tool);

  return resource ? { _meta: { ui: { resourceUri: resource.uri } } } : {};
}

export function registerMcpApps(server: McpServer) {
  for (const { name, uri, view } of resources) {
    server.registerResource(name, uri, metadata, () => ({
      contents: [{ uri, ...metadata, text: appHtml(name, view) }],
    }));
  }
}

function appHtml(name: string, view: Parameters<typeof startMcpApp>[0]) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${name}</title>
  <style>
    :root { color-scheme: light dark; }
    :root[data-theme="light"] { color-scheme: light; }
    :root[data-theme="dark"] { color-scheme: dark; }
    body {
      margin: 0;
      color: light-dark(#242522, #f3f3ed);
      background: light-dark(#fafaf7, #1b1d19);
      font: 1rem/1.5 system-ui, sans-serif;
      overflow-wrap: anywhere;
    }
    main { padding: 1rem; }
    h1 { margin: 0; font-size: 1.25rem; }
    h2 { margin: 1rem 0 0.25rem; font-size: 1rem; }
    p { margin: 0.25rem 0 0; }
    #status:empty { margin: 0; }
    .muted { color: light-dark(#50534c, #bfc5b9); }
    .totals { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 11rem), 1fr)); gap: 0.5rem; }
    .card {
      margin: 0.5rem 0 0;
      padding: 0.625rem 0.75rem;
      border: 1px solid light-dark(#d1d6cb, #585e53);
      border-radius: 0.5rem;
    }
    .card h2 { margin-top: 0; }
    dl { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 0.25rem 0.75rem; margin: 0; }
    dd { margin: 0; text-align: end; font-variant-numeric: tabular-nums; }
    .imported { border-inline-start: 2px solid currentColor; padding-inline-start: 0.625rem; white-space: pre-wrap; }
  </style>
</head>
<body>
  <main aria-labelledby="title">
    <h1 id="title">${name}</h1>
    <p id="status" role="status"></p>
    <div id="details"></div>
  </main>
  <script>(${startMcpApp.toString()})(${JSON.stringify(view)}, ${JSON.stringify(packageJson.version)});</script>
</body>
</html>`;
}
