import { DOCUMENT } from '@angular/common';
import {
  Component,
  DestroyRef,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { CopyCode } from '@nive/web-angular/shared/copy-code/copy-code';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { watchReconciliation } from '@nive/web-angular/shared/realtime/watch-reconciliation';
import { LoadingSkeleton, Button, Card, Field, Heading, Input, Link, LinkButton, Text } from '@nive/web-angular/ui';
import { Session } from '@nive/web-angular/auth/session/session';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';

import { ExampleVaultDevices } from '../../db/example-vault-devices/example-vault-devices';
import { VaultProfile } from '../../db/vault-profile';
import { VaultWorkspace } from '../../db/vault-workspace';
import { vaultWorkspaceProviders } from '../../db/vault-workspace-providers';
import { VaultWorkspaces } from '../../db/vault-workspaces';
import { BrowserRealtimeSession } from '../../shared/realtime/browser-realtime-session';

import { AgentEnrollment } from './agent-enrollment';
import { agentStep } from './agent-step';

type Step = ReturnType<typeof agentStep>;

const titles: Record<Step, string> = {
  checking: $localize`:@@agentSetupHeading:Set up your agent`,
  install: $localize`:@@agentInstall:Install the runtime`,
  'sign-in': $localize`:@@agentSignIn:Sign in the agent`,
  init: $localize`:@@agentInit:Create the vault from the agent`,
  join: $localize`:@@agentJoin:Link your agent to your vault`,
  pair: $localize`:@@agentPair:Link this browser`,
  syncing: $localize`:@@agentSync:Sync this browser`,
  locked: $localize`:@@agentUnlock:Open your vault`,
  done: $localize`:@@agentDone:Your agent and browser are connected`,
};

const progress: Record<Step, number> = {
  checking: 0,
  install: 1,
  'sign-in': 2,
  init: 3,
  join: 3,
  pair: 4,
  syncing: 4,
  locked: 0,
  done: 5,
};

@Component({
  selector: 'app-agent-setup',
  providers: [AgentEnrollment],
  imports: [
    LoadingSkeleton,
    Button,
    Card,
    CopyCode,
    ExampleVaultDevices,
    Field,
    Heading,
    Input,
    Link,
    LinkButton,
    NavigationHeading,
    RouterLink,
    Text,
  ],
  templateUrl: './agent-setup.html',
})
export class AgentSetup {
  private readonly view = inject(DOCUMENT).defaultView;
  private readonly destroyRef = inject(DestroyRef);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly session = inject(Session);
  private readonly realtime = inject(BrowserRealtimeSession, { optional: true });
  private readonly account = inject(AgentEnrollment);
  private readonly directory = inject(VaultWorkspaces);
  private readonly profile = inject(VaultProfile);

  private readonly params = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });
  private readonly signedIn = signal<boolean | null>(null);
  private readonly agentEnrolled = signal<boolean | null>(null);
  private readonly origin = signal('');

  private readonly sessionSignal = this.session.cancellation();

  private wake?: () => void;
  private manualCheck?: () => void;
  private enrollmentChanged = false;

  protected readonly links = inject(SurfaceLinks);
  protected readonly workspace = inject(VaultWorkspace);

  protected readonly setupError = signal(false);
  protected readonly invalidLink = signal(false);

  protected readonly requestId = computed(() => this.params().get('requestId'));
  protected readonly rpId = computed(() => this.profile.current()?.rpId);
  protected readonly step = computed(() =>
    agentStep({
      signedIn: this.signedIn(),
      vault: this.vaultState(),
      showSignIn: this.params().get('signIn') === '1' || this.requestId() !== null,
      agentEnrolled: this.agentEnrolled(),
      browser: this.browserState(),
    }),
  );
  protected readonly title = computed(() => titles[this.step()]);
  protected readonly number = computed(() => progress[this.step()]);
  protected readonly announcement = computed(() => {
    switch (this.step()) {
      case 'init':
      case 'join':
        return $localize`:@@agentSignInComplete:Your agent is signed in.`;
      case 'pair':
        return $localize`:@@agentVaultComplete:Your agent is linked.`;
      case 'syncing':
        return $localize`:@@agentPairComplete:Browser linked. Syncing the vault.`;
      case 'done':
        return $localize`:@@agentSyncComplete:You linked the browser and synced your vault.`;
      default:
        return '';
    }
  });
  protected readonly install = computed(() =>
    [
      'pnpm nx build cli-runtime',
      `alias nive='"/absolute/path/to/node" "/absolute/path/to/nive/dist/apps/cli/runtime/cli.mjs"'`,
      `export NIVE_WEB_ORIGIN=${JSON.stringify(this.origin())}`,
    ].join('\n'),
  );
  protected readonly config = computed(() =>
    JSON.stringify(
      {
        mcpServers: {
          nive: {
            command: '/absolute/path/to/node',
            args: ['/absolute/path/to/nive/dist/apps/cli/runtime/main.mjs'],
            env: { NIVE_WEB_ORIGIN: this.origin() },
          },
        },
      },
      null,
      2,
    ),
  );
  protected readonly login = computed(() => {
    const address = this.session.user()?.email ?? '<email>';

    return `nive login --email '${address.replaceAll("'", "'\\''")}'`;
  });

  protected readonly target = this.workspace.target;
  protected readonly invalidMessage = $localize`:@@agentInvalidLink:Paste the approval link from your terminal for this Nive site.`;
  protected readonly installLabel = $localize`:@@agentCopyInstall:Copy installation commands`;
  protected readonly configLabel = $localize`:@@agentCopyConfig:Copy MCP configuration`;
  protected readonly loginLabel = $localize`:@@agentCopyLogin:Copy sign-in command`;
  protected readonly initLabel = $localize`:@@agentCopyInit:Copy vault creation command`;
  protected readonly joinLabel = $localize`:@@agentCopyJoin:Copy command to link your agent`;

  readonly inline = input(false);
  readonly connected = output<boolean>();

  protected review(event: Event, link: HTMLInputElement): Promise<boolean> | void {
    event.preventDefault();
    const requestId = parseApprovalLink(link.value.trim(), this.links.origin('app') ?? this.origin());

    this.invalidLink.set(!requestId);

    if (requestId) {
      return this.router.navigate([], { relativeTo: this.route, queryParams: { requestId }, replaceUrl: true });
    }
  }

  protected checkAgainNow(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.manualCheck = resolve;
      this.refresh();
    });
  }

  protected refresh(): void {
    this.wake?.();
  }

  protected browserPaired(): void {
    this.enrollmentChanged = true;
    this.refresh();
  }

  private vaultState() {
    if (!this.workspace.bindingLoaded()) {
      return 'checking';
    }

    return this.target() ? 'exists' : 'missing';
  }

  private browserState() {
    if (!this.workspace.hasBinding()) {
      return 'unlinked';
    }

    if (!this.workspace.vaultReady()) {
      return 'locked';
    }

    const resource = this.workspace.privateResource;
    const pulled = resource.synchronized() || (!this.inline() && resource.verifiedCursor() !== null);

    return pulled && resource.object() !== null ? 'synced' : 'syncing';
  }

  private async reconcile(abortSignal: AbortSignal): Promise<void> {
    try {
      const signedIn = await this.account.signedIn(abortSignal);

      abortSignal.throwIfAborted();
      this.signedIn.set(signedIn);

      const needsVault = this.enrollmentChanged || !this.target() || !this.workspace.bindingLoaded();

      if (needsVault && !this.workspace.busy()) {
        await this.workspace.detectPersonal();

        this.enrollmentChanged = false;
      }

      const target = this.target();

      if (target && this.signedIn()) {
        const enrolled = await this.directory.localAgentEnrolled(target, abortSignal);

        abortSignal.throwIfAborted();
        this.agentEnrolled.set(enrolled);
      }

      this.setupError.set(false);
    } catch {
      if (!abortSignal.aborted) {
        this.setupError.set(true);
      }
    }
  }

  private readonly start = afterNextRender(() => {
    const view = this.view;

    if (!view) {
      return;
    }

    this.origin.set(view.location.origin);
    const lifetime = new AbortController();
    const abortSignal = AbortSignal.any([lifetime.signal, this.sessionSignal]);
    const watch = watchReconciliation(
      view,
      async () => {
        const finish = this.manualCheck;

        this.manualCheck = undefined;

        try {
          await this.reconcile(abortSignal);
        } finally {
          finish?.();
        }
      },
      () => Boolean(this.realtime?.connected()),
    );

    this.wake = watch.wake;
    this.refresh();

    this.destroyRef.onDestroy(() => {
      watch.stop();
      this.manualCheck?.();
      lifetime.abort();
    });
  });

  private readonly socketHints = effect(() => {
    this.realtime?.connected();
    this.realtime?.sessionChanges();
    this.realtime?.vaultPairingChanges();

    untracked(() => this.refresh());
  });

  private readonly reportConnection = effect(() => {
    if (!this.inline()) {
      return;
    }

    const ready = this.step() === 'done';

    untracked(() => this.connected.emit(ready));
  });
}

@Component({
  selector: 'app-agent-setup-page',
  imports: [AgentSetup],
  providers: vaultWorkspaceProviders,
  template: '<app-agent-setup />',
})
export class AgentSetupPage {}

function parseApprovalLink(value: string, origin: string): string | null {
  if (!URL.canParse(value)) {
    return null;
  }

  const url = new URL(value);
  const requestId = url.searchParams.get('requestId');

  return url.origin === origin &&
    !url.username &&
    !url.password &&
    !url.hash &&
    /^\/(en|es)\/security\/devices\/review$/.test(url.pathname) &&
    url.searchParams.size === 1 &&
    requestId &&
    /^[a-f0-9-]{36}$/.test(requestId)
    ? requestId
    : null;
}
