import { Component, inject } from '@angular/core';
import { AuthShell } from '@nive/web-angular/auth/shared/auth-shell/auth-shell';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';
import { Heading, Link } from '@nive/web-angular/ui';

@Component({
  selector: 'app-vault-offline',
  imports: [AuthShell, Heading, Link, NavigationHeading],
  templateUrl: './offline.html',
})
export class VaultOffline {
  protected readonly links = inject(SurfaceLinks);
}
