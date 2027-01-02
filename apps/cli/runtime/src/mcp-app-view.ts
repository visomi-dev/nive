// This function is embedded in the HTML resource. All runtime references must be local or browser APIs.
export function startMcpApp(view: 'summary' | 'import' | 'household', version: string) {
  type HostContext = { locale?: string; theme?: 'light' | 'dark' };
  type ViewResult = {
    status?: string;
    error?: string;
    summary?: string;
    spaceWarning?: string;
    unresolved?: { group: number; account: boolean; rows: number[] }[];
    data?: {
      summary?: {
        month: string;
        totals: { currency: string; incomeMinor: string; expenseMinor: string }[];
        accounts: { currency: string; name: string; balanceMinor: string }[];
        forHousehold?: {
          totals: { currency: string; minor: string }[];
          accounts: { accountName: string; currency: string; minor: string }[];
        };
      };
    };
  };
  type HostMessage = {
    jsonrpc?: string;
    id?: number | string;
    method?: string;
    result?: { hostContext?: HostContext };
    params?: { structuredContent?: ViewResult } & HostContext;
  };

  const copy = {
    en: {
      summary: 'Monthly summary',
      import: 'Import review',
      household: 'Household vault',
      waiting: 'Waiting for the tool result…',
      unavailable: 'This view is unavailable.',
      empty: 'There are no accounts for this month.',
      income: 'Income',
      expense: 'Expenses',
      forHousehold: 'For the Household',
      balances: 'Month-end balances',
      accountNames: 'Account names may include imported text.',
      importData: 'Import review data (may include imported text)',
      group: 'Group',
      missingAccount: 'Choose a destination account.',
      rows: 'Rows to review',
      statuses: {
        locked: 'The vault is locked.',
        unlocked: 'The vault is unlocked.',
        revoked: 'This device’s vault access was removed.',
        not_enrolled: 'This device has not joined the vault.',
        login_required: 'Sign in to the Nive runtime first.',
        approval_required: 'This import needs approval.',
        exported: 'The plan is ready for terminal review.',
        needs_review: 'Some import details need review.',
        applied: 'The import was applied.',
        already_applied: 'This import was already applied.',
        decline: 'You declined the import.',
        cancel: 'The import was canceled.',
        cancelled: 'The import was canceled.',
      },
    },
    es: {
      summary: 'Resumen del mes',
      import: 'Revisión de la importación',
      household: 'Bóveda del hogar',
      waiting: 'Esperando el resultado…',
      unavailable: 'Esta vista no está disponible.',
      empty: 'No hay cuentas para este mes.',
      income: 'Ingresos',
      expense: 'Gastos',
      forHousehold: 'Para el Hogar',
      balances: 'Saldos al cierre del mes',
      accountNames: 'Los nombres de las cuentas pueden incluir texto importado.',
      importData: 'Datos de la revisión (pueden incluir texto importado)',
      group: 'Grupo',
      missingAccount: 'Elige una cuenta de destino.',
      rows: 'Filas por revisar',
      statuses: {
        locked: 'La bóveda está bloqueada.',
        unlocked: 'La bóveda está abierta.',
        revoked: 'Se quitó el acceso de este dispositivo a la bóveda.',
        not_enrolled: 'Este dispositivo aún no está vinculado a la bóveda.',
        login_required: 'Primero inicia sesión en el runtime de Nive.',
        approval_required: 'Esta importación requiere aprobación.',
        exported: 'El plan está listo para revisar en la terminal.',
        needs_review: 'Hay detalles de la importación por revisar.',
        applied: 'Se aplicó la importación.',
        already_applied: 'Esta importación ya se había aplicado.',
        decline: 'Rechazaste la importación.',
        cancel: 'Se canceló la importación.',
        cancelled: 'Se canceló la importación.',
      },
    },
  };

  const doc = document;
  const root = doc.documentElement;
  const main = doc.querySelector('main')!;
  const heading = doc.querySelector('h1')!;
  const status = doc.querySelector('#status')!;
  const details = doc.querySelector('#details')!;
  const host = window.parent;
  const initializeId = 1;
  let initialized = false;
  let context: HostContext = {};
  let result: ViewResult | undefined;
  let height = -1;

  function add(parent: Element, tag: string, value?: string, className?: string) {
    const element = doc.createElement(tag);

    element.textContent = value ?? '';

    if (className) {
      element.className = className;
    }

    parent.append(element);

    return element;
  }

  function money(minor: string, currency: string) {
    const language = root.lang === 'es' ? 'es-MX' : 'en';
    const digits = new Intl.NumberFormat(language, { style: 'currency', currency }).resolvedOptions()
      .minimumFractionDigits!;
    const sign = minor.startsWith('-') ? '−' : '';
    const magnitude = minor.replace(/^-/, '').padStart(digits + 1, '0');
    const whole = magnitude.slice(0, magnitude.length - digits);
    // Both supported Nive locales use a decimal point.
    const fraction = digits ? `.${magnitude.slice(-digits)}` : '';

    return `${currency} ${sign}${new Intl.NumberFormat(language).format(BigInt(whole))}${fraction}`;
  }

  function renderSummary(summary: NonNullable<NonNullable<ViewResult['data']>['summary']>, labels: typeof copy.en) {
    if (summary.accounts.length === 0) {
      add(details, 'p', labels.empty);

      return;
    }

    const totals = add(details, 'div', undefined, 'totals');

    for (const { currency, incomeMinor, expenseMinor } of summary.totals) {
      const breakdown = add(totals, 'section', undefined, 'card');

      add(breakdown, 'h2', currency);
      const list = add(breakdown, 'dl');

      for (const [label, amount] of [
        [labels.income, incomeMinor],
        [labels.expense, expenseMinor],
      ]) {
        add(list, 'dt', label);
        add(list, 'dd', money(amount, currency));
      }
    }

    if (summary.forHousehold?.totals.length) {
      add(details, 'h2', labels.forHousehold);

      for (const { currency, minor } of summary.forHousehold.totals) {
        add(details, 'p', money(minor, currency));
      }

      const sharedAccounts = add(details, 'dl', undefined, 'card');

      for (const { accountName, currency, minor } of summary.forHousehold.accounts) {
        add(add(sharedAccounts, 'dt'), 'bdi', accountName);
        add(sharedAccounts, 'dd', money(minor, currency));
      }
    }

    add(details, 'h2', labels.balances);
    add(details, 'p', labels.accountNames, 'muted');
    const accounts = add(details, 'dl', undefined, 'card');

    for (const { name, currency, balanceMinor } of summary.accounts) {
      add(add(accounts, 'dt'), 'bdi', name);
      add(accounts, 'dd', money(balanceMinor, currency));
    }
  }

  function renderImport(value: ViewResult, labels: typeof copy.en) {
    if (typeof value.summary === 'string') {
      const card = add(details, 'section', undefined, 'card');

      add(card, 'h2', labels.importData);
      add(add(card, 'p', undefined, 'imported'), 'bdi', value.summary);
    }

    for (const { group, account, rows } of value.unresolved ?? []) {
      const card = add(details, 'section', undefined, 'card');

      add(card, 'h2', `${labels.group} ${group}`);

      if (account) {
        add(card, 'p', labels.missingAccount);
      }

      if (rows.length) {
        add(card, 'p', `${labels.rows} · ${rows.join(', ')}`);
      }
    }
  }

  function render() {
    const spanish = /^es(?:-|$)/i.test(context.locale ?? '');
    const labels = spanish ? copy.es : copy.en;

    root.lang = spanish ? 'es' : 'en';
    root.dataset['theme'] = context.theme ?? '';
    heading.textContent = labels[view];
    doc.title = labels[view];
    details.replaceChildren();

    if (!result) {
      status.textContent = labels.waiting;

      return;
    }

    const summary = result.data?.summary;

    if (view === 'summary' && summary) {
      status.textContent = summary.month;
      renderSummary(summary, labels);

      return;
    }

    const code = result.error ?? result.status ?? '';

    status.textContent = Object.hasOwn(labels.statuses, code)
      ? labels.statuses[code as keyof typeof labels.statuses]
      : labels.unavailable;

    if (view === 'import') {
      renderImport(result, labels);
    } else if (view === 'household' && typeof result.spaceWarning === 'string') {
      add(details, 'p', result.spaceWarning, 'card');
    }
  }

  function send(message: object) {
    // Native hosts and sandbox proxies can have opaque origins. Messages contain only protocol metadata and dimensions.
    host.postMessage({ jsonrpc: '2.0', ...message }, '*');
  }

  const observer = new ResizeObserver(() => {
    const next = main.offsetHeight;

    if (next === height) {
      return;
    }

    height = next;
    send({ method: 'ui/notifications/size-changed', params: { height } });
  });

  function completeInitialization(initial: NonNullable<HostMessage['result']>) {
    initialized = true;
    context = initial.hostContext ?? {};
    render();
    send({ method: 'ui/notifications/initialized' });
    observer.observe(main);
  }

  function receive(event: MessageEvent<HostMessage | null>) {
    const message = event.data;

    if (event.source !== host || message?.jsonrpc !== '2.0') {
      return;
    }

    if (!initialized) {
      if (message.id === initializeId && message.result) {
        completeInitialization(message.result);
      }

      return;
    }

    switch (message.method ?? '') {
      case 'ui/notifications/tool-result':
        result = message.params?.structuredContent ?? {};
        render();
        break;
      case 'ui/notifications/host-context-changed':
        context = { ...context, ...message.params };
        render();
        break;
      case 'ui/notifications/tool-cancelled':
        result = { status: 'cancelled' };
        render();
        break;
      case 'ui/resource-teardown':
        observer.disconnect();
        window.removeEventListener('message', receive);
        send({ id: message.id, result: {} });
        break;
      case 'ping':
        send({ id: message.id, result: {} });
        break;
    }
  }

  render();
  window.addEventListener('message', receive);
  send({
    id: initializeId,
    method: 'ui/initialize',
    params: {
      appInfo: { name: 'Nive', version },
      appCapabilities: { availableDisplayModes: ['inline'] },
      protocolVersion: '2026-01-26',
    },
  });
}
