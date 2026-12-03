import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { email, form, FormField, required, type SchemaPathTree } from '@angular/forms/signals';

import { NavigationHeading } from '../shared/navigation-heading';
import { LanguageSwitcher } from '../i18n/language-switcher/language-switcher';
import {
  Button,
  Field,
  Input,
  Table,
  AppShell,
  Sidebar,
  Topbar,
  Navbar,
  NavItem,
  Label,
  Select,
  ThemeSelect,
  Heading,
  Text,
  Card,
  Link,
} from '../ui';
import { BrowserPrivacy } from '../observability/browser-privacy/browser-privacy';
import { ConsentNotice } from '../observability/consent-notice/consent-notice';
import { PrivacyLink } from '../observability/privacy-link/privacy-link';

function validateEmail(path: SchemaPathTree<{ email: string }>): void {
  required(path.email);
  email(path.email);
}

@Component({
  imports: [
    BrowserPrivacy,
    ConsentNotice,
    PrivacyLink,
    NavigationHeading,
    LanguageSwitcher,
    Button,
    Field,
    Input,
    Table,
    AppShell,
    Sidebar,
    Topbar,
    Navbar,
    NavItem,
    Label,
    Select,
    ThemeSelect,
    Heading,
    Text,
    Card,
    Link,
    FormField,
  ],
  selector: 'app-foundations',
  templateUrl: './foundations.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Foundations {
  readonly count = signal(0);
  readonly emailModel = signal({ email: '' });
  readonly attempted = signal(false);
  readonly manualInvalid = signal(false);

  readonly emailForm = form(this.emailModel, validateEmail);

  readonly emailError = $localize`:@@fieldError:Enter a valid email address.`;
  readonly manualEmailError = $localize`:@@fieldManualError:This example address is unavailable.`;

  checkField(event: Event): void {
    event.preventDefault();
    this.attempted.set(true);
  }

  resetField(): void {
    this.emailForm().reset({ email: '' });
    this.attempted.set(false);
    this.manualInvalid.set(false);
  }

  increment() {
    this.count.update((value) => value + 1);
  }

  reset() {
    this.count.set(0);
  }

  protected showEmailError(): void {
    this.manualInvalid.set(true);
  }
}
