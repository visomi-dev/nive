import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, inject, input, signal } from '@angular/core';
import { RouterLink } from '@angular/router';

import { isAdminSession, Session } from '../../auth/session/session';
import { LanguageSwitcher } from '../../i18n/language-switcher/language-switcher';
import { AppShell, Button, Navbar, NavItem, Sidebar, ThemeSwitcher, Topbar } from '../../ui';
import { BrandMark } from '../brand-mark/brand-mark';

const observability = {
  path: '/admin/observability',
  label: $localize`:@@observabilityTitle:Observability`,
  icon: 'M3 20h18M5 14l4-5 4 3 6-7',
};

@Component({
  selector: 'app-workspace-frame',
  imports: [
    AppShell,
    BrandMark,
    Button,
    LanguageSwitcher,
    Navbar,
    NavItem,
    NgTemplateOutlet,
    RouterLink,
    Sidebar,
    ThemeSwitcher,
    Topbar,
  ],
  templateUrl: './workspace-frame.html',
  styleUrl: './workspace-frame.css',
  host: { class: 'contents' },
})
export class WorkspaceFrame {
  private readonly session = inject(Session);

  protected readonly sidebarCompact = signal(false);

  readonly setup = input(false);
  readonly concealed = input(false);
  protected readonly sidebarVisible = computed(() => !this.setup() && !this.concealed());

  readonly destination = input.required<string>();
  protected readonly mobileDestination = computed(() =>
    this.destination() === observability.path ? '/menu' : this.destination(),
  );

  protected readonly primaryItems = [
    { path: '/home', label: $localize`:@@authHome:Home`, icon: 'M3 10 12 3l9 7v11h-6v-7H9v7H3Z' },
    {
      path: '/personal',
      label: $localize`:@@personalNavLabel:Personal`,
      icon: 'M4 7h15v13H4zM4 7l12-4 2 4m1 5h-5v4h5',
    },
    {
      path: '/household',
      label: $localize`:@@householdTitle:Household`,
      icon: 'M2 21v-2a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v2m6 0v-2a4 4 0 0 0-3-3.9M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm4-4a4 4 0 0 1 0 8',
    },
    { path: '/menu', label: $localize`:@@shellMenu:Menu`, icon: 'M4 6h16M4 12h16M4 18h16' },
  ];

  protected readonly sidebarItems = computed(() =>
    isAdminSession(this.session) ? [...this.primaryItems, observability] : this.primaryItems,
  );

  protected readonly expandSidebar = $localize`:@@shellExpandSidebar:Expand sidebar`;
  protected readonly collapseSidebar = $localize`:@@shellCollapseSidebar:Collapse sidebar`;

  readonly controls = input(false);

  protected toggleSidebar(): void {
    this.sidebarCompact.update((compact) => !compact);
  }
}
