import { DatePipe, DOCUMENT, NgTemplateOutlet } from '@angular/common';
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
  viewChild,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { exampleVaultPairingLinkSchema } from '@visomi-stack/shared-db';
import { CopyCode } from '@nive/web-angular/shared/copy-code/copy-code';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { watchReconciliation } from '@nive/web-angular/shared/realtime/watch-reconciliation';
import {
  LoadingSkeleton,
  Button,
  Card,
  Disclosure,
  Field,
  Heading,
  Input,
  Link,
  LinkButton,
  Text,
} from '@nive/web-angular/ui';
import { Session } from '@nive/web-angular/auth/session/session';
import { webOrigin } from '@nive/web-angular/shared/web-surface';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';

import { ExampleVaultPairingNotices } from '../../db/example-vault-pairing-notices';
import { ExampleVaultDevices } from '../../db/example-vault-devices/example-vault-devices';
import { VaultProfile } from '../../db/vault-profile';
import { VaultWorkspace } from '../../db/vault-workspace';
import { vaultWorkspaceProviders } from '../../db/vault-workspace-providers';
import { VaultWorkspaces } from '../../db/vault-workspaces';
import { BrowserRealtimeSession } from '../../shared/realtime/browser-realtime-session';

import { AgentClientSetup, runtimeCommand } from './agent-client-setup';
import { AgentEnrollment } from './agent-enrollment';
import { agentStep } from './agent-step';

type Step = ReturnType<typeof agentStep> | 'account-link' | 'vault-link' | 'vault-review';

const titles: Record<Step, string> = {
  checking: $localize`:@@agentSetupHeading:Connect your AI assistant`,
  install: $localize`:@@agentInstall:Connect your assistant`,
  'sign-in': $localize`:@@agentSignIn:Sign in with your AI assistant`,
  'account-link': $localize`:@@agentOpenAccountLink:Open the account request`,
  'vault-link': $localize`:@@agentOpenVaultLink:Open the vault request`,
  init: $localize`:@@agentInit:Create your vault from your assistant`,
  join: $localize`:@@agentJoin:Connect your AI assistant to Nive`,
  'vault-review': $localize`:@@agentVaultReview:Approve access to your vault`,
  pair: $localize`:@@agentPair:Link this browser`,
  syncing: $localize`:@@agentSync:Sync this browser`,
  locked: $localize`:@@agentUnlock:Unlock your vault`,
  done: $localize`:@@agentDone:Your assistant is ready`,
};

const progress: Record<Step, number> = {
  checking: 0,
  install: 1,
  'sign-in': 2,
  'account-link': 3,
  init: 4,
  join: 4,
  'vault-link': 5,
  'vault-review': 5,
  pair: 5,
  syncing: 5,
  locked: 0,
  done: 6,
};

@Component({
  selector: 'app-agent-setup',
  providers: [AgentEnrollment],
  imports: [
    AgentClientSetup,
    LoadingSkeleton,
    Button,
    Card,
    CopyCode,
    DatePipe,
    Disclosure,
    ExampleVaultDevices,
    Field,
    Heading,
    Input,
    Link,
    LinkButton,
    NavigationHeading,
    NgTemplateOutlet,
    RouterLink,
    Text,
  ],
  templateUrl: './agent-setup.html',
})
export class AgentSetup {
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly session = inject(Session);
  private readonly realtime = inject(BrowserRealtimeSession, { optional: true });
  private readonly account = inject(AgentEnrollment);
  private readonly directory = inject(VaultWorkspaces);
  private readonly profile = inject(VaultProfile);
  private readonly notices = inject(ExampleVaultPairingNotices);

  private readonly params = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });
  private readonly signedIn = signal<boolean | null>(null);
  private readonly agentEnrolled = signal<boolean | null>(null);
  private readonly origin = signal('');
  private readonly checkedVault = signal(false);

  private readonly view = this.document.defaultView;
  private readonly sessionSignal = this.session.cancellation();

  private wake?: () => void;
  private manualCheck?: () => void;
  private enrollmentChanged = false;

  protected readonly links = inject(SurfaceLinks);
  protected readonly workspace = inject(VaultWorkspace);

  protected readonly setupError = signal(false);
  protected readonly invalidLink = signal(false);

  protected readonly requestId = computed(() => {
    const id = this.params().get('requestId');

    return id && /^[a-f0-9-]{36}$/.test(id) ? id : null;
  });
  protected readonly pendingVaultRequests = computed(() => {
    const target = this.workspace.target();

    if (!target || !this.workspace.hasBinding()) {
      return [];
    }

    return this.notices
      .pending()
      .filter(({ tenantId, scopeId }) => tenantId === target.tenantId && scopeId === target.scopeId);
  });
  protected readonly rpId = computed(() => this.profile.current()?.rpId);
  protected readonly step = computed<Step>(() => {
    const signIn = this.params().get('signIn');
    const step = agentStep({
      signedIn: this.signedIn(),
      vault: this.vaultState(),
      showSignIn: signIn === '1' || signIn === '2',
      agentEnrolled: this.agentEnrolled(),
      browser: this.browserState(),
    });

    if (step === 'sign-in' && signIn === '2') {
      return 'account-link';
    }

    if (step === 'join' && this.workspace.hasBinding()) {
      if (this.requestId()) {
        return 'vault-review';
      }

      if (this.params().get('join') === '1' || this.pendingVaultRequests().length) {
        return 'vault-link';
      }
    }

    return step;
  });
  protected readonly onComputer = computed(() => ['install', 'sign-in', 'init', 'join'].includes(this.step()));
  protected readonly title = computed(() => titles[this.step()]);
  protected readonly number = computed(() => progress[this.step()]);
  protected readonly announcement = computed(() => {
    switch (this.step()) {
      case 'init':
      case 'join':
        return $localize`:@@agentSignInComplete:Your assistant is signed in to your account.`;
      case 'vault-link':
        return this.pendingVaultRequests().length
          ? $localize`:@@agentVaultRequestsAvailable:Vault requests are ready to review.`
          : '';
      case 'pair':
        return $localize`:@@agentVaultComplete:Your assistant is linked.`;
      case 'syncing':
        return $localize`:@@agentPairComplete:Browser linked. Syncing your data.`;
      case 'done':
        return $localize`:@@agentSyncComplete:Your browser is linked and your data has synced.`;
      default:
        return '';
    }
  });
  protected readonly login = computed(() => {
    const address = this.session.user()?.email ?? '<email>';

    return `${runtimeCommand} login --email '${address.replaceAll("'", "'\\''")}'`;
  });

  protected readonly requestTimes = this.notices.requestTimes;
  protected readonly initCommand = `${runtimeCommand} init`;
  protected readonly joinCommand = `${runtimeCommand} join`;
  protected readonly target = this.workspace.target;
  protected readonly invalidMessage = $localize`:@@agentInvalidLink:Paste the approval link from your terminal for this Nive site.`;
  protected readonly loginLabel = $localize`:@@agentCopyLogin:Copy sign-in command`;
  protected readonly initLabel = $localize`:@@agentCopyInit:Copy vault creation command`;
  protected readonly joinLabel = $localize`:@@agentCopyJoin:Copy the command to connect your assistant`;

  readonly inline = input(false);
  readonly connected = output<boolean>();

  readonly vaultDiscoveryPending = computed(() => !this.checkedVault());

  protected reviewAccount(event: Event, link: HTMLInputElement): void {
    event.preventDefault();
    const origin = this.origin();
    const requestId = parseApprovalLink(link.value.trim(), origin);

    this.invalidLink.set(!requestId);

    if (!requestId) {
      return;
    }

    const href = this.links.href('app', `/security/devices/review?requestId=${requestId}`);
    // Keep the setup tab open so it can resume once the terminal signs in.
    const review = this.view?.open('about:blank', '_blank');

    if (review) {
      review.opener = null;
      review.location.replace(href);
    } else {
      this.view?.location.assign(href);
    }
  }

  protected reviewVault(event: Event, link: HTMLInputElement): Promise<boolean> | void {
    event.preventDefault();
    const requestId = parseVaultApprovalLink(
      link.value.trim(),
      [this.origin(), webOrigin(this.document, 'runtime-origin')],
      this.target(),
    );

    this.invalidLink.set(!requestId);

    if (requestId) {
      return this.router.navigate([], { relativeTo: this.route, queryParams: { requestId } });
    }
  }

  protected checkAgainNow(): Promise<void> {
    this.setupError.set(false);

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
        this.checkedVault.set(true);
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
        this.checkedVault.set(true);
        this.setupError.set(true);
      }
    }
  }

  private readonly loadRequestTimes = effect((cleanup) => {
    const requests = this.pendingVaultRequests();

    if (this.step() !== 'vault-link' || !requests.length) {
      return;
    }

    const controller = new AbortController();

    cleanup(() => controller.abort());
    untracked(() => void this.notices.readRequestTimes(requests, controller.signal).catch(() => undefined));
  });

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
  providers: vaultWorkspaceProviders('personal'),
  template: '<app-agent-setup />',
})
export class AgentSetupPage {
  private readonly workspace = inject(VaultWorkspace);

  private readonly agentSetup = viewChild(AgentSetup);

  readonly returnPending = computed(() => this.agentSetup()?.vaultDiscoveryPending() ?? true);
  readonly returnVault = computed(() => (this.returnPending() || this.workspace.hasBinding() ? this.workspace : null));
  readonly hideAppNavigation = computed(() => !this.workspace.bindingLoaded() || !this.workspace.enrolled());

  readonly hidePairingNotices = () => true;
}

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
    /^\/(?:app\/)?(en|es)\/security\/devices\/review$/.test(url.pathname) &&
    url.searchParams.size === 1 &&
    requestId &&
    /^[a-f0-9-]{36}$/.test(requestId)
    ? requestId
    : null;
}

function parseVaultApprovalLink(
  value: string,
  origins: (string | undefined)[],
  target: ReturnType<VaultWorkspace['target']>,
) {
  if (!target || !URL.canParse(value)) {
    return null;
  }

  const url = new URL(value);
  const params = url.searchParams;
  const link = exampleVaultPairingLinkSchema.safeParse({
    tenantId: params.get('tenantId'),
    scopeId: params.get('scopeId'),
    objectId: params.get('objectId'),
    requestId: params.get('requestId'),
  });

  if (
    !link.success ||
    !origins.includes(url.origin) ||
    url.username ||
    url.password ||
    url.hash ||
    !/^\/(?:app\/)?(en|es)\/vault\/pairing$/.test(url.pathname) ||
    params.size !== 5 ||
    params.get('sample') !== 'vault-backup' ||
    link.data.tenantId !== target.tenantId ||
    link.data.scopeId !== target.scopeId ||
    link.data.objectId !== target.scopeId
  ) {
    return null;
  }

  return link.data.requestId;
}
