import { computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, type UrlMatcher } from '@angular/router';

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
