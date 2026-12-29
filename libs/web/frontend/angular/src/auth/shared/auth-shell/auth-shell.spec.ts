import { Component, LOCALE_ID } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { AuthNavigation } from '../navigation';

import { AuthShell } from './auth-shell';

@Component({
  imports: [AuthShell],
  template: '<app-auth-shell><h1>Sign up</h1></app-auth-shell>',
})
class SignupPage {}

it.each([
  { locale: 'en', origin: null, expected: '/' },
  { locale: 'es-MX', origin: 'https://www.example.test', expected: 'https://www.example.test/es/' },
])('projects the page into the entry frame and links the logo for $locale', async ({ locale, origin, expected }) => {
  const meta = document.createElement('meta');

  meta.name = 'web-site-origin';

  if (origin) {
    meta.content = origin;
    document.head.append(meta);
  }

  try {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: LOCALE_ID, useValue: locale },
        { provide: AuthNavigation, useValue: { returnQuery: () => ({}) } },
      ],
    });
    const fixture = TestBed.createComponent(SignupPage);

    await fixture.whenStable();

    const element: HTMLElement = fixture.nativeElement;

    expect(element.querySelector('main section h1')?.textContent).toBe('Sign up');
    expect(element.querySelector('header a')?.getAttribute('href')).toBe(expected);
    expect(element.querySelector('header app-language-switcher')).not.toBeNull();
    expect(element.querySelector('header [data-theme-switcher]')).not.toBeNull();
    expect(element.querySelectorAll('app-privacy-link')).toHaveLength(1);
    expect(element.querySelector('main section')?.lastElementChild?.matches('app-privacy-link')).toBe(true);
    expect(element.querySelector('footer')).toBeNull();
  } finally {
    meta.remove();
  }
});
