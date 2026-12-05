import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { Welcome } from './welcome';

async function welcome() {
  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  const fixture = TestBed.createComponent(Welcome);

  await fixture.whenStable();

  return fixture.nativeElement as HTMLElement;
}

it('offers agent setup first and web setup as the secondary action', async () => {
  const host = await welcome();

  expect([...host.querySelectorAll('a')].map((link) => [link.textContent.trim(), link.getAttribute('href')])).toEqual([
    ['Connect my agent', '/welcome/agent'],
    ['Set up on the web', '/personal?setup=web'],
  ]);
});

it('keeps both decorative illustrations visible with a static reduced-motion style', async () => {
  const host = await welcome();

  expect(host.querySelectorAll('svg[aria-hidden="true"] .connection')).toHaveLength(2);

  const css = [...document.querySelectorAll('style')].map((style) => style.textContent).join('\n');

  expect(css).toMatch(/prefers-reduced-motion:\s*reduce[^}]+animation:\s*none/);
});
