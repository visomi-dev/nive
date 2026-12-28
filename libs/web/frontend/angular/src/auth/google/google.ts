import { DOCUMENT } from '@angular/common';
import { CSP_NONCE, DestroyRef, LOCALE_ID, Service, afterRenderEffect, inject, signal } from '@angular/core';

import { webSurface } from '../../shared/web-surface';
import type { ChangeProofRef } from '../shared/change-proof/change-proof';
import { AuthHttp } from '../shared/http';
import { Session } from '../session/session';
import type { Factor, FactorPending, Pending, SessionView, SessionResult } from '../session/models';
import { Theme } from '../../ui/theme/theme';

export type GoogleAccountPending = Pending & {
  factor: 'account';
  methods: { passkey: boolean; password: boolean };
};
export type GoogleResult = SessionView | (Pending & { factor: 'email' }) | GoogleAccountPending;

type GoogleApi = {
  accounts: {
    id: {
      initialize: (options: {
        client_id: string;
        nonce: string;
        auto_select: boolean;
        callback: (result: { credential: string }) => void;
      }) => void;
      renderButton: (
        element: HTMLElement,
        options: {
          type: string;
          theme: string;
          size: string;
          width: string;
          text: string;
          shape: string;
          locale: string;
        },
      ) => void;
      cancel: () => void;
    };
  };
};
let library: Promise<GoogleApi> | null = null;

@Service({ autoProvided: false })
export class Google {
  private readonly document = inject(DOCUMENT);
  private readonly nonce = inject(CSP_NONCE, { optional: true });
  private readonly http = inject(AuthHttp);
  private readonly destroyRef = inject(DestroyRef);
  private readonly session = inject(Session);
  private readonly theme = inject(Theme);
  private readonly locale = inject(LOCALE_ID);

  private readonly width = signal(0);
  private readonly focused = signal(false);
  private readonly renderingState = signal(false);

  private readonly renderer = signal<((width: number, dark: boolean) => void) | null>(null);
  private readonly language = this.locale.startsWith('es') ? 'es' : 'en';

  private buttonLifetime: AbortController | undefined;
  private readonly cleanup = this.destroyRef.onDestroy(() => this.buttonLifetime?.abort());

  readonly rendering = this.renderingState.asReadonly();

  async button(
    element: HTMLElement,
    intent: 'login' | 'link' | 'reauth',
    {
      complete,
      failed,
      allowed = () => true,
      requireEmail = false,
      proof,
      processing = () => undefined,
    }: {
      complete: (result: GoogleResult) => void;
      failed: (error: unknown) => void;
      allowed?: () => boolean;
      requireEmail?: boolean;
      proof?: ChangeProofRef;
      processing?: (active: boolean) => void;
    },
  ): Promise<void> {
    this.buttonLifetime?.abort();
    this.renderingState.set(false);
    const controller = new AbortController();
    const lifetime = controller.signal;
    const cancellation = this.session.cancellation();

    this.buttonLifetime = controller;

    if (webSurface(this.document) === 'vault') {
      throw new Error('google_unavailable');
    }

    const pending = await this.http.request<Pending & { clientId: string; nonce: string }>('POST', '/google/start', {
      intent,
      ...(proof && { proof }),
      ...(requireEmail && { requireEmail }),
    });
    const google = await this.load();

    if (this.destroyRef.destroyed) {
      return;
    }

    lifetime.throwIfAborted();
    cancellation.throwIfAborted();

    let used = false;
    let active = false;

    cancellation.addEventListener(
      'abort',
      () => {
        controller.abort();
        element.replaceChildren();
        this.renderingState.set(false);

        if (active) {
          processing(false);
        }

        failed(new DOMException('Cancelled', 'AbortError'));
      },
      { once: true, signal: lifetime },
    );

    google.accounts.id.initialize({
      client_id: pending.clientId,
      nonce: pending.nonce,
      auto_select: false,
      callback: (result) => {
        if (used || lifetime.aborted || cancellation.aborted || !allowed()) {
          return;
        }

        used = true;
        active = true;
        processing(true);
        const finish = () =>
          this.http.request<GoogleResult>('POST', '/google/complete', {
            flowId: pending.flowId,
            idToken: result.credential,
          });

        void finish()
          .then((value) => {
            if (!(!lifetime.aborted && !cancellation.aborted)) {
              return;
            }

            active = false;
            processing(false);
            complete(value);
          })
          .catch((error) => {
            if (!(!lifetime.aborted && !cancellation.aborted)) {
              return;
            }

            active = false;
            processing(false);
            failed(error);
          });
      },
    });

    this.width.set(element.clientWidth);
    this.focused.set(false);
    let renderedWidth = 0;
    let renderedDark: boolean | undefined;

    this.renderingState.set(true);
    this.renderer.set((width, dark) => {
      const buttonWidth = Math.min(400, Math.floor(width));

      // Never replace controls after credential submission or reuse a consumed nonce.
      if (
        used ||
        lifetime.aborted ||
        cancellation.aborted ||
        (buttonWidth === renderedWidth && dark === renderedDark)
      ) {
        return;
      }

      try {
        element.replaceChildren();
        google.accounts.id.renderButton(element, {
          type: 'standard',
          theme: dark ? 'filled_black' : 'outline',
          size: 'large',
          width: String(buttonWidth),
          text: 'continue_with',
          shape: 'rectangular',
          locale: this.language,
        });

        renderedWidth = buttonWidth;
        renderedDark = dark;
      } catch (error) {
        failed(error);
      } finally {
        this.renderingState.set(false);
      }
    });

    const observer = new ResizeObserver(() => this.width.set(element.clientWidth));

    observer.observe(element);
    element.addEventListener('focusin', () => this.focused.set(true), { signal: lifetime });
    element.addEventListener('focusout', () => this.focused.set(false), { signal: lifetime });
    lifetime.addEventListener('abort', () => observer.disconnect(), { once: true });
  }

  verify(flowId: string, code: string): Promise<SessionView | GoogleAccountPending> {
    return this.http.request('POST', '/google/email/verify', { flowId, code });
  }

  unlink(id: string, proof: ChangeProofRef): Promise<SessionResult | null> {
    return this.http.request('DELETE', `/google/${encodeURIComponent(id)}`, { proof });
  }

  startAccountPasskey(flowId: string, verifier: string): Promise<{ launchRef: string }> {
    return this.http.request('POST', '/google/account/passkey/start', { flowId, verifier });
  }

  completeAccountPasskey(flowId: string, verifier: string, completion: string): Promise<SessionView> {
    return this.http.request('POST', '/google/account/passkey/complete', { flowId, verifier, completion });
  }

  startAccountPassword(flowId: string, password: string): Promise<FactorPending> {
    return this.http.request('POST', '/google/account/password/start', { flowId, password });
  }

  verifyAccountPassword(flowId: string, factor: Factor): Promise<SessionView> {
    return this.http.request('POST', '/google/account/password/verify', { flowId, factor });
  }

  cancelAccountConfirmation(flowId: string): Promise<{ cancelled: true }> {
    return this.http.request('POST', '/google/account/cancel', { flowId });
  }

  private load(): Promise<GoogleApi> {
    const view = this.document.defaultView as (Window & { google?: GoogleApi }) | null;

    if (view?.google) {
      return Promise.resolve(view.google);
    }

    if (library) {
      return library;
    }

    library = new Promise((resolve, reject) => {
      if (!view) {
        reject(new Error('browser_required'));

        return;
      }

      // Google requires an executable external script; Angular templates do not execute script elements.
      const script = this.document.createElement('script');

      script.src = `https://accounts.google.com/gsi/client?hl=${this.language}`;
      script.async = true;

      if (this.nonce) {
        script.nonce = this.nonce;
      }

      const timer = view.setTimeout(() => {
        script.remove();
        library = null;
        reject(new Error('google_unavailable'));
      }, 15000);

      script.onload = () => {
        view.clearTimeout(timer);

        if (view.google) {
          resolve(view.google);
        } else {
          library = null;
          reject(new Error('google_unavailable'));
        }
      };

      script.onerror = () => {
        view.clearTimeout(timer);
        script.remove();
        library = null;
        reject(new Error('google_unavailable'));
      };

      this.document.head.append(script);
    });

    return library;
  }

  private readonly updatePresentation = afterRenderEffect({
    write: () => {
      const render = this.renderer();
      const width = this.width();
      const dark = this.theme.isDark();

      // Keep keyboard focus in the provider frame; apply the latest layout when focus leaves it.
      if (render && width > 0 && !this.focused()) {
        render(width, dark);
      }
    },
  });
}
