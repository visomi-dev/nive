import { Component, afterNextRender, computed, effect, inject, signal, viewChild } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { exampleVaultPairingLinkSchema } from '@visomi-stack/shared-db';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Heading, Link } from '@nive/web-angular/ui';

import { VaultPinReset } from '../pin-reset/pin-reset';
import { ExampleVaultDevices } from '../../db/example-vault-devices/example-vault-devices';
import { vaultTargetSchema } from '../../db/vault-contracts';
import { VaultProfile } from '../../db/vault-profile';
import { VaultWorkspaces } from '../../db/vault-workspaces';

@Component({
  selector: 'app-vault-pairing',
  imports: [NavigationHeading, Heading, Link, RouterLink, ExampleVaultDevices, VaultPinReset],
  providers: [VaultProfile, VaultWorkspaces],
  templateUrl: './pairing.html',
})
export class VaultPairing {
  private readonly profile = inject(VaultProfile);
  private readonly route = inject(ActivatedRoute);

  private readonly devices = viewChild(ExampleVaultDevices);

  private readonly params = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });
  private readonly rendered = signal(false);
  private readonly fragment = toSignal(this.route.fragment, { initialValue: this.route.snapshot.fragment });

  private readonly vaultProfile = signal<Awaited<ReturnType<VaultProfile['load']>>>(undefined);

  protected readonly forgotPin = computed(
    () => this.fragment() === 'forgot-pin' || this.params().get('reset') === 'pin',
  );
  protected readonly recoverWords = computed(() => this.fragment() === '12-words');
  protected readonly connectingElsewhere = computed(() => this.fragment() === 'another-browser');
  protected readonly recovering = computed(() => this.devices()?.recovering() ?? false);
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
  protected readonly householdPairing = computed(() => this.params().get('kind') === 'family');
  protected readonly resetReturnPath = computed(() => {
    if (this.householdPairing()) {
      return '/household';
    }

    switch (this.params().get('from')) {
      case 'personal':
        return '/personal';
      case 'home':
        return '/home';
      default:
        return '/vault';
    }
  });
  protected readonly pairingRequestId = computed(() => {
    const target = this.pairingTargets()[0];
    const parsed = exampleVaultPairingLinkSchema.safeParse({ ...target, requestId: this.params().get('requestId') });

    return parsed.success && this.pairingBackedSample() ? parsed.data.requestId : undefined;
  });

  private readonly activatePairing = afterNextRender(() => this.rendered.set(true));

  private readonly verifyPairingProfile = effect((cleanup) => {
    if (
      !this.rendered() ||
      this.forgotPin() ||
      this.connectingElsewhere() ||
      !this.pairingTargets().length ||
      this.vaultProfile()
    ) {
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
}
