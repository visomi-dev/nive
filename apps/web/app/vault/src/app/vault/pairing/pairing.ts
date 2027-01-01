import { DOCUMENT, Location } from '@angular/common';
import { Component, afterNextRender, computed, effect, inject, linkedSignal, signal, viewChild } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { exampleVaultPairingLinkSchema } from '@visomi-stack/shared-db';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Heading, Link } from '@nive/web-angular/ui';
import { safeReturnTo } from '@nive/web-angular/auth/session/navigation';
import { householdPath, personalPath, vaultSettingsPath } from '@nive/web-angular/auth/session/workspace-return';

import { WorkspaceBackLink } from '../../shared/workspace-back-link';
import { vaultMessage } from '../../shared/vault/vault-messages';
import { VaultPinReset } from '../pin-reset/pin-reset';
import { savedPinResetReturn } from '../vault-navigation';
import { ExampleVaultDevices } from '../../db/example-vault-devices/example-vault-devices';
import { vaultAddressSchema, type VaultTarget } from '../../db/vault-contracts';
import { VaultProfile } from '../../db/vault-profile';
import { VaultWorkspaces } from '../../db/vault-workspaces';

type PairingProfile = NonNullable<Awaited<ReturnType<VaultProfile['load']>>> | 'loading' | 'failed' | 'retrying';

@Component({
  selector: 'app-vault-pairing',
  imports: [
    NavigationHeading,
    Button,
    Heading,
    Link,
    RouterLink,
    ExampleVaultDevices,
    VaultPinReset,
    WorkspaceBackLink,
  ],
  providers: [VaultProfile, VaultWorkspaces],
  templateUrl: './pairing.html',
})
export class VaultPairing {
  private readonly profile = inject(VaultProfile);
  private readonly workspaces = inject(VaultWorkspaces);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly location = inject(Location);
  private readonly document = inject(DOCUMENT);

  private readonly devices = viewChild(ExampleVaultDevices);

  private readonly params = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });
  private readonly rendered = signal(false);
  private readonly fragment = toSignal(this.route.fragment, { initialValue: this.route.snapshot.fragment });
  private readonly returnAfterVerification = signal<string | undefined>(undefined);
  private readonly selectedTarget = signal<VaultTarget | null>(null);

  protected readonly pairingAddress = computed(() => {
    const params = this.params();
    const target = vaultAddressSchema.safeParse({
      tenantId: params.get('tenantId'),
      scopeId: params.get('scopeId'),
      objectId: params.get('objectId'),
    });

    return target.success ? target.data : null;
  });
  private readonly profileState = linkedSignal({
    source: this.pairingAddress,
    computation: (): PairingProfile => 'loading',
  });

  protected readonly retryingProfile = computed(() => this.profileState() === 'retrying');
  protected readonly profileFailed = computed(() => this.profileState() === 'failed' || this.retryingProfile());
  protected readonly forgotPin = computed(
    () => this.fragment() === 'forgot-pin' || this.params().get('reset') === 'pin',
  );
  protected readonly recoverWords = computed(() => this.fragment() === '12-words');
  protected readonly connectingElsewhere = computed(() => this.fragment() === 'another-browser');
  protected readonly recovering = computed(() => this.devices()?.recovering() ?? false);
  protected readonly pairingBackedSample = computed(() => this.params().get('sample') === 'vault-backup');
  protected readonly pairingRelyingParty = computed(() => {
    const profile = this.profileState();

    return typeof profile !== 'string' && profile.objectBackups && this.pairingBackedSample() ? profile.rpId : '';
  });
  protected readonly pairingTargets = computed(() => {
    const address = this.pairingAddress();
    const target = this.selectedTarget();

    return target &&
      address?.tenantId === target.tenantId &&
      address.scopeId === target.scopeId &&
      address.objectId === target.objectId
      ? [target]
      : [];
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
  protected readonly workspaceReturn = computed(() => {
    const state = this.router.lastSuccessfulNavigation()?.extras.state ?? this.location.getState();
    const saved = (state as { workspaceReturn?: unknown } | null)?.workspaceReturn ?? this.returnAfterVerification();

    const allowed = this.householdPairing() ? householdPath : personalPath;

    if (typeof saved !== 'string') {
      return;
    }

    const pathname = saved.split(/[?#]/, 1)[0];

    if (pathname === '/menu/security') {
      return saved === '/menu/security' ? saved : undefined;
    }

    if (allowed.test(pathname) || vaultSettingsPath.test(pathname)) {
      const destination = safeReturnTo(saved, '/');

      if (destination) {
        return destination + new URL(saved, 'https://internal.invalid').hash;
      }
    }

    return undefined;
  });
  protected readonly returnPath = computed(() => this.workspaceReturn()?.split(/[?#]/, 1)[0]);
  protected readonly methods = computed(() => this.fragment() === 'vault-local-methods');
  protected readonly returnLink = computed(() => {
    const saved = this.workspaceReturn();

    return saved
      ? this.router.parseUrl(saved)
      : this.router.createUrlTree([this.resetReturnPath()], {
          queryParams: this.connectingElsewhere() ? null : this.pairingAddress(),
        });
  });
  protected readonly pairingRequestId = computed(() => {
    const target = this.pairingAddress();
    const parsed = exampleVaultPairingLinkSchema.safeParse({ ...target, requestId: this.params().get('requestId') });

    return parsed.success && this.pairingBackedSample() ? parsed.data.requestId : undefined;
  });

  protected readonly profileError = vaultMessage('unavailable');

  protected retryProfile(): void {
    if (this.profileState() === 'failed') {
      this.profileState.set('retrying');
    }
  }

  private readonly activatePairing = afterNextRender(() => {
    const target = this.pairingAddress();

    if (target && this.params().get('reset') === 'pin') {
      this.returnAfterVerification.set(savedPinResetReturn(this.document.defaultView, target));
    }

    this.rendered.set(true);
  });

  private readonly verifyPairingProfile = effect((cleanup) => {
    const state = this.profileState();
    const address = this.pairingAddress();

    if (!this.rendered() || this.connectingElsewhere() || !address || (state !== 'loading' && state !== 'retrying')) {
      return;
    }

    const controller = new AbortController();

    cleanup(() => controller.abort());
    void Promise.all([
      this.workspaces.resolveTarget(address, controller.signal),
      this.forgotPin() ? undefined : this.profile.load(),
    ]).then(
      ([target, profile]) => {
        if (controller.signal.aborted) {
          return;
        }

        this.selectedTarget.set(target);

        if (!this.forgotPin()) {
          this.profileState.set(profile ?? 'failed');
        }
      },
      () => {
        if (!controller.signal.aborted) {
          this.profileState.set('failed');
        }
      },
    );
  });
}
