import { TestBed } from '@angular/core/testing';

import { AgentClientSetup } from './agent-client-setup';

const config = {
  mcpServers: { nive: { command: 'npx', args: ['-y', '@gonive/mcp'] } },
};

it('starts on Claude Code and exposes the four clients as one radio group', async () => {
  const fixture = TestBed.createComponent(AgentClientSetup);
  const host: HTMLElement = fixture.nativeElement;

  await fixture.whenStable();

  expect(host.querySelector('legend')?.textContent).toBe('Which AI assistant do you use?');
  expect(host.querySelectorAll('input[name="agent-client"]')).toHaveLength(4);
  expect(host.querySelector('input:checked')?.closest('label')?.textContent?.trim()).toBe('Claude Code');
  expect(host.querySelector('code')?.textContent).toBe('claude mcp add nive -- npx -y @gonive/mcp');
});

it.each([
  ['Claude Code', 'claude mcp add nive -- npx -y @gonive/mcp', 'Copy setup command', 'Run this command'],
  ['Codex', 'codex mcp add nive -- npx -y @gonive/mcp', 'Copy setup command', 'Run this command'],
  ['Claude Desktop', JSON.stringify(config, null, 2), 'Copy connection settings', 'Edit Config'],
  [
    'Other compatible assistants (MCP)',
    JSON.stringify(config, null, 2),
    'Copy connection settings',
    'If your app has server settings',
  ],
])('shows and copies the exact setup for %s', async (name, command, label, help) => {
  const clipboard = navigator.clipboard;
  const writeText = vi.fn().mockResolvedValue(undefined);

  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

  try {
    const fixture = TestBed.createComponent(AgentClientSetup);
    const host: HTMLElement = fixture.nativeElement;

    await fixture.whenStable();

    const choice = [...host.querySelectorAll('label')].find((item) => item.textContent?.trim() === name)!;

    choice.querySelector('input')!.click();

    await fixture.whenStable();

    expect(choice.querySelector('input')?.checked).toBe(true);
    expect(host.textContent).toContain(help);
    expect(host.querySelector('code')?.textContent).toBe(command);
    expect(host.querySelector('a[download]')).toBeNull();

    host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click();

    await fixture.whenStable();

    expect(writeText).toHaveBeenCalledExactlyOnceWith(command);
  } finally {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
  }
});
