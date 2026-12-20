import { Component, signal } from '@angular/core';
import { CopyCode } from '@nive/web-angular/shared/copy-code/copy-code';
import { LinkButton, Radio, RadioCard, Text } from '@nive/web-angular/ui';

export const runtimeCommand = 'npx -y @gonive/mcp';

// Provisional. Set to '/downloads/nive.mcpb' once the vault host serves the extension.
const claudeDesktopDownloadUrl = '';

const clients = [
  { id: 'claude-code', name: 'Claude Code', command: `claude mcp add nive -- ${runtimeCommand}` },
  { id: 'codex', name: 'Codex', command: `codex mcp add nive -- ${runtimeCommand}` },
  { id: 'claude-desktop', name: 'Claude Desktop' },
  { id: 'other', name: $localize`:@@agentOtherClients:Other compatible assistants (MCP)` },
] as const;

@Component({
  selector: 'app-agent-client-setup',
  host: { class: 'block min-w-0 space-y-4' },
  imports: [CopyCode, LinkButton, Radio, RadioCard, Text],
  templateUrl: './agent-client-setup.html',
})
export class AgentClientSetup {
  protected readonly selected = signal<(typeof clients)[number]>(clients[0]);

  protected readonly clients = clients;
  protected readonly desktopDownload = claudeDesktopDownloadUrl;
  protected readonly commandLabel = $localize`:@@agentCopyClientCommand:Copy setup command`;
  protected readonly configLabel = $localize`:@@agentCopyConfig:Copy connection settings`;
  protected readonly config = JSON.stringify(
    { mcpServers: { nive: { command: 'npx', args: ['-y', '@gonive/mcp'] } } },
    null,
    2,
  );
}
