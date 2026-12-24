import { computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, type UrlMatcher } from '@angular/router';
import type { Ledger } from '@nive/finance';

export function topicMatcher(topic: string, views: readonly string[]): UrlMatcher {
  return (segments) => {
    const [section, view, action] = segments;
    const subpath = segments
      .slice(1)
      .map(({ path }) => path)
      .join('/');

    if (section?.path !== topic || (subpath && !views.includes(subpath))) {
      return null;
    }

    return { consumed: segments, posParams: { ...(view && { view }), ...(action && { action }) } };
  };
}

export function topicRoute() {
  const route = inject(ActivatedRoute);
  const params = toSignal(route.paramMap, { initialValue: route.snapshot.paramMap });
  const fragment = toSignal(route.fragment, { initialValue: route.snapshot.fragment });
  const view = computed(() => params().get('view'));

  return {
    routed: Boolean(route.snapshot.routeConfig?.matcher),
    view,
    id: computed(() => {
      const current = view();

      return current === 'detail' || current === 'edit' ? (fragment() ?? current) : current;
    }),
    action: computed(() => (view() === 'edit' ? 'edit' : params().get('action'))),
  };
}

const legacySections: Record<string, string[]> = {
  'personal-today': [],
  'today-accounts': ['accounts'],
  'today-available': ['budget'],
  'today-pending': ['budget', 'carryover'],
  'today-recent': ['movements'],
  movements: ['movements'],
  'personal-movements': ['movements'],
  'personal-movements-title': ['movements'],
  'personal-accounts': ['accounts'],
  'personal-account-form': ['accounts', 'add'],
  'personal-budgets': ['budget'],
  'budget-form-title': ['budget', 'add'],
  'personal-shopping': ['shopping'],
  'shopping-create-title': ['shopping', 'add'],
  'personal-import': ['movements', 'add', 'import'],
  'personal-import-file': ['movements', 'add', 'import'],
  'budget-carryover-title': ['budget', 'carryover'],
};

export function legacyTopic(fragment: string, ledger?: Ledger | null): string[] | undefined {
  if (Object.hasOwn(legacySections, fragment)) {
    return legacySections[fragment];
  }

  if (fragment.startsWith('debt-plan-')) {
    return ['debts', 'detail'];
  }

  if (fragment.startsWith('shopping-')) {
    const id = fragment.slice('shopping-'.length);

    return ledger?.shoppingLists?.some((list) => list.id === id) ? ['shopping', 'detail'] : undefined;
  }

  if (ledger?.goals?.some(({ id }) => id === fragment)) {
    return ['goals', 'detail'];
  }

  if (ledger?.accounts.some(({ id }) => id === fragment)) {
    return ['accounts', 'detail'];
  }

  if (ledger?.movements.some(({ id }) => id === fragment)) {
    return ['movements', 'detail'];
  }

  return undefined;
}

export function legacyDestinationFragment(topic: readonly string[], fragment: string): string | undefined {
  if (!topic.length) {
    return undefined;
  }

  return topic[0] === 'shopping' && topic[1] === 'detail' ? fragment.slice('shopping-'.length) : fragment;
}
