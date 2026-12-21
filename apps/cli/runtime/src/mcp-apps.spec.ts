import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ErrorCode, TextResourceContentsSchema } from '@modelcontextprotocol/sdk/types.js';
import { expect, it } from 'vitest';

import packageJson from '../package.json' with { type: 'json' };

import { mcpAppToolMetadata, registerMcpApps } from './mcp-apps';

const views = [
  ['nive_summary', 'Monthly summary', 'ui://nive/monthly-summary'],
  ['nive_prepare_import', 'Import review', 'ui://nive/import-review'],
  ['nive_household_status', 'Household vault', 'ui://nive/household-status'],
] as const;

it('links only the three view tools using MCP Apps metadata', () => {
  for (const [tool, , uri] of views) {
    expect(mcpAppToolMetadata(tool)).toEqual({ _meta: { ui: { resourceUri: uri } } });
  }

  expect(mcpAppToolMetadata('nive_add_account')).toEqual({});
});

it('serves static HTML resources with a CSP that grants no origins', async () => {
  const server = new McpServer({ name: 'test', version: '1.0.0' });
  const client = new Client({ name: 'test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mimeType = 'text/html;profile=mcp-app';
  const _meta = { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] } } };

  registerMcpApps(server);

  await server.connect(serverTransport);

  try {
    await client.connect(clientTransport);

    expect(client.getServerCapabilities()).toHaveProperty('resources');

    await expect(client.listResources()).resolves.toEqual({
      resources: views.map(([, name, uri]) => ({ name, uri, mimeType, _meta })),
    });

    for (const [, name, uri] of views) {
      const resource = await client.readResource({ uri });

      expect(resource.contents).toEqual([{ uri, mimeType, _meta, text: expect.stringContaining('<!doctype html>') }]);
      const { text } = TextResourceContentsSchema.parse(resource.contents[0]);

      expect(text).toContain(`<title>${name}</title>`);
      expect(text).toContain("connect-src 'none'");
      expect(text).toContain(`, ${JSON.stringify(packageJson.version)});</script>`);
      expect(text).not.toMatch(/(?:<script[^>]+src|<link|<img|\bfetch\(|\binnerHTML\b)/);
    }

    await expect(client.readResource({ uri: 'ui://nive/other' })).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
    });
  } finally {
    await client.close();

    await server.close();
  }
});
