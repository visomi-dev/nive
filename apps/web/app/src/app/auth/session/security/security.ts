import { Component, afterNextRender, computed, effect, inject, signal, untracked } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { exampleVaultPairingLinkSchema } from '@visomi-stack/shared-db';

import { ExampleVaultDevices } from '../../../db/example-vault-devices/example-vault-devices';
import { vaultTargetSchema } from '../../../db/vault-contracts';
import { VaultProfile } from '../../../db/vault-profile';
import { NavigationHeading } from '../../../shared/navigation-heading';
import { LoadingSkeleton, Heading, Text, Link, Card } from '../../../ui';
import { AuthHttp } from '../../shared/http';
import { Action } from '../../shared/action';
import { AuthFeedback } from '../../shared/feedback/feedback';
import { Methods, type MethodsView } from '../methods';
import { Session } from '../session';

@Component({
  selector: 'app-security',
  imports: [
    LoadingSkeleton,
    NavigationHeading,
    Heading,
    Text,
    Link,
    Card,
    RouterLink,
    AuthFeedback,
    ExampleVaultDevices,
  ],
  providers: [Action, AuthHttp, Methods, VaultProfile],
  templateUrl: './security.html',
})
export class Security {
  private readonly api = inject(Methods);
  private readonly profile = inject(VaultProfile);
  private readonly route = inject(ActivatedRoute);

  private readonly params = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });
  private readonly rendered = signal(false);

  private readonly vaultProfile = signal<Awaited<ReturnType<VaultProfile['load']>>>(undefined);

  protected readonly pairingBackedSample = computed(() => this.params().get('sample') === 'vault-backup');
  protected readonly pairingRelyingParty = computed(() => {
    const profile = this.vaultProfile();

    return profile?.objectBackups && this.pairingBackedSample() ? profile.rpId : '';
  });
  protected readonly pairingTargets = computed(() => {
    const params = this.params();
    const target = vaultTargetSchema.safeParse({
      tenantId: params.get('tenantId'),
      scopeId: params.get('scopeId'),
      objectId: params.get('objectId'),
    });

    return target.success ? [target.data] : [];
  });
  protected readonly vaultPairingTarget = computed(() =>
    this.pairingBackedSample() ? this.pairingTargets()[0] : undefined,
  );
  protected readonly householdPairing = computed(() => this.params().get('kind') === 'family');
  protected readonly pairingRequestId = computed(() => {
    const target = this.pairingTargets()[0];
    const parsed = exampleVaultPairingLinkSchema.safeParse({ ...target, requestId: this.params().get('requestId') });

    return parsed.success && this.pairingBackedSample() ? parsed.data.requestId : undefined;
  });

  readonly session = inject(Session);
  readonly action = inject(Action);

  readonly methods = signal<MethodsView | null>(null);

  readonly enabled = $localize`:@@authEnabled:Enabled`;
  readonly disabled = $localize`:@@authNotEnabled:Not enabled`;

  private readonly activatePairing = afterNextRender(() => this.rendered.set(true));

  private readonly verifyPairingProfile = effect((cleanup) => {
    if (!this.rendered() || !this.pairingTargets().length || this.vaultProfile()) {
      return;
    }

    const controller = new AbortController();

    cleanup(() => controller.abort());
    void this.profile.load().then((profile) => {
      if (!controller.signal.aborted) {
        this.vaultProfile.set(profile);
      }
    });
  });

  private readonly loadMethods = effect(() => {
    if (!this.rendered() || this.vaultPairingTarget() || this.methods()) {
      return;
    }

    untracked(
      () =>
        void this.action.run(
          async () => {
            const methods = await this.api.list();

            this.methods.set(methods);

            await this.session.loadProviders();
          },
          { name: 'load' },
        ),
    );
  });
}
