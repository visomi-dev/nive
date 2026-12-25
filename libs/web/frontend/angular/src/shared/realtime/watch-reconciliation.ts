/**
 * Socket hints wake the reader; occasional HTTP checks recover missed messages and suspended tabs.
 * The first hint reads at once. Hints within `gap` milliseconds of a read share the next one.
 */
export function watchReconciliation(
  view: Window,
  refresh: () => void | Promise<void>,
  connected: () => boolean,
  gap = 0,
) {
  let timer: number | undefined;
  let nextRead = 0;
  let stopped = false;
  let checking = false;
  let queued = false;

  const schedule = (delay: number) => {
    view.clearTimeout(timer);
    timer = view.setTimeout(() => void check(), delay);
  };
  // Never wait longer than the gap, even if the device clock moves back.
  const scheduleHint = () => schedule(Math.min(gap, Math.max(0, nextRead - Date.now())));
  const scheduleFallback = () => schedule(connected() ? 30_000 : 10_000);

  const check = async () => {
    queued = false;

    if (stopped || view.document.visibilityState === 'hidden') {
      return;
    }

    checking = true;
    nextRead = Date.now() + gap;

    try {
      await refresh();
    } finally {
      checking = false;

      if (!stopped) {
        if (queued) {
          scheduleHint();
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
      scheduleHint();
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
