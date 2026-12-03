/** Socket hints wake the reader; occasional HTTP checks recover missed messages and suspended tabs. */
export function watchReconciliation(view: Window, refresh: () => void | Promise<void>, connected: () => boolean) {
  let timer: number | undefined;
  let stopped = false;
  let checking = false;
  let queued = false;

  const schedule = (delay: number) => {
    view.clearTimeout(timer);
    timer = view.setTimeout(() => void check(), delay);
  };
  const scheduleFallback = () => schedule(connected() ? 30_000 : 10_000);

  const check = async () => {
    queued = false;

    if (stopped || view.document.visibilityState === 'hidden') {
      return;
    }

    checking = true;

    try {
      await refresh();
    } finally {
      checking = false;

      if (!stopped) {
        if (queued) {
          schedule(0);
        } else {
          scheduleFallback();
        }
      }
    }
  };
  const wake = () => {
    if (stopped || queued || view.document.visibilityState === 'hidden') {
      return;
    }

    queued = true;

    if (!checking) {
      schedule(0);
    }
  };

  view.document.addEventListener('visibilitychange', wake);
  view.addEventListener('pageshow', wake);
  scheduleFallback();

  return {
    wake,
    stop: () => {
      stopped = true;
      view.clearTimeout(timer);
      view.document.removeEventListener('visibilitychange', wake);
      view.removeEventListener('pageshow', wake);
    },
  };
}
