import { formatMoney, safeTerminalText } from '@nive/finance';

import type { ShoppingComparisonReport } from './shopping-comparison-report';

const copy = {
  es: {
    spent: 'Pagaste',
    recorded: 'Monto anotado',
    usual: 'Lo de siempre',
    counted: 'Monto comparado',
    outside: 'Fuera de la comparación',
    more: 'más de lo normal',
    less: 'menos de lo normal',
    same: 'Lo mismo de siempre',
    drivers: 'Lo que más cambió',
    missing: 'Lo que faltó',
    moreMissing: (count: number) => `Y ${count} más`,
    byCategory: 'Por categoría',
    oneOffs: 'Compras ocasionales y por única vez',
    status: {
      'not-purchase': 'Este movimiento no es una compra.',
      'no-items': 'Esta compra no tiene artículos anotados.',
      voided: 'Esta compra se anuló.',
      'insufficient-history': 'Necesitas más compras para saber qué sueles comprar.',
      'limited-history': 'Hay demasiadas compras para hacer la comparación.',
      'nothing-due': 'En esta fecha todavía no tocaba volver a comprar lo de siempre.',
    },
    reasons: {
      quantity: 'Cambió la cantidad',
      'price-up': 'Subió el precio',
      'price-down': 'Bajó el precio',
      first: 'Primera vez',
      missing: 'No venía en esta compra',
      'one-off': 'Por única vez',
      occasional: 'De vez en cuando',
    },
    categories: {
      produce: 'Frutas y verduras',
      'meat-fish': 'Carne y pescado',
      'dairy-eggs': 'Lácteos y huevos',
      bakery: 'Pan y repostería',
      pantry: 'Despensa',
      frozen: 'Congelados',
      drinks: 'Bebidas',
      cleaning: 'Limpieza',
      'personal-care': 'Cuidado personal',
      'household-needs': 'Artículos para el hogar',
      uncategorized: 'Sin categoría',
    },
  },
  en: {
    spent: 'You paid',
    recorded: 'Recorded amount',
    usual: 'Usual',
    counted: 'Amount compared',
    outside: 'Outside the comparison',
    more: 'more than usual',
    less: 'less than usual',
    same: 'Same as usual',
    drivers: 'What changed most',
    missing: 'What was missing',
    moreMissing: (count: number) => `And ${count} more`,
    byCategory: 'By category',
    oneOffs: 'One-offs and occasional buys',
    status: {
      'not-purchase': 'This entry is not a purchase.',
      'no-items': 'This purchase has no items listed.',
      voided: 'This purchase was voided.',
      'insufficient-history': 'There are too few past purchases to tell what you usually buy.',
      'limited-history': 'There are too many past purchases to compare.',
      'nothing-due': 'Your usual items weren’t due yet on this date.',
    },
    reasons: {
      quantity: 'Quantity changed',
      'price-up': 'Price went up',
      'price-down': 'Price went down',
      first: 'First time',
      missing: 'Missing from this purchase',
      'one-off': 'One-off',
      occasional: 'Now and then',
    },
    categories: {
      produce: 'Fruit and vegetables',
      'meat-fish': 'Meat and fish',
      'dairy-eggs': 'Dairy and eggs',
      bakery: 'Bread and pastries',
      pantry: 'Pantry',
      frozen: 'Frozen foods',
      drinks: 'Drinks',
      cleaning: 'Cleaning',
      'personal-care': 'Personal care',
      'household-needs': 'Home supplies',
      uncategorized: 'Uncategorized',
    },
  },
};

export function formatShoppingComparison(
  report: ShoppingComparisonReport,
  locale = Intl.DateTimeFormat().resolvedOptions().locale,
): string {
  const words = copy[/^es(?:-|$)/i.test(locale) ? 'es' : 'en'];
  const { currency, status, totalMinor, comparedMinor, outsideComparisonMinor } = report;
  const money = (minor: string) => {
    const sign = minor.startsWith('-') ? '-' : '';
    const symbol = currency === 'MXN' || currency === 'USD' ? '$' : `${currency} `;

    return `${sign}${symbol}${formatMoney(minor.replace(/^-/, ''), currency).replace(/\.00$/, '')}`;
  };
  const change = (minor: string) => {
    if (minor === '0') {
      return words.same;
    }

    const lower = minor.startsWith('-');

    return `${money(minor.replace(/^-/, ''))} ${lower ? words.less : words.more}`;
  };
  const signed = (minor: string) => `${BigInt(minor) > 0n ? '+' : ''}${money(minor)}`;
  const amountLabel = ['not-purchase', 'voided'].includes(status) ? words.recorded : words.spent;
  const lines = [`${report.date} · ${currency} · ${amountLabel} ${money(totalMinor)}`];

  if (status !== 'compared') {
    lines.push(words.status[status]);
  } else if (report.usualMinor !== null && report.differenceMinor !== null) {
    lines.push(`${change(report.differenceMinor)} · ${words.usual} ${money(report.usualMinor)}`);

    if (outsideComparisonMinor && outsideComparisonMinor !== '0' && comparedMinor !== null) {
      lines.push(`${words.counted} ${money(comparedMinor)} · ${words.outside} ${money(outsideComparisonMinor)}`);
    }
  }

  if (report.mostChanged.length) {
    lines.push(
      words.drivers,
      ...report.mostChanged.map(
        ({ name, differenceMinor, reason }) =>
          `  ${safeTerminalText(name)} · ${signed(differenceMinor)} · ${words.reasons[reason]}`,
      ),
    );
  }

  if (report.missing.length) {
    lines.push(
      words.missing,
      ...report.missing.map(({ name, differenceMinor }) => `  ${safeTerminalText(name)} · ${signed(differenceMinor)}`),
    );

    if (report.moreMissing) {
      lines.push(`  ${words.moreMissing(report.moreMissing)}`);
    }
  }

  if (report.oneOffs.length) {
    lines.push(
      words.oneOffs,
      ...report.oneOffs.map(
        ({ name, amountMinor, reason }) =>
          `  ${safeTerminalText(name)} · ${money(amountMinor)} · ${words.reasons[reason]}`,
      ),
    );
  }

  if (report.categories.length) {
    lines.push(
      words.byCategory,
      ...report.categories.map(({ category, amountMinor, usualMinor, differenceMinor }) =>
        [
          `  ${words.categories[category]}`,
          money(amountMinor),
          ...(usualMinor === null || differenceMinor === null
            ? []
            : [`${words.usual} ${money(usualMinor)}`, change(differenceMinor)]),
        ].join(' · '),
      ),
    );
  }

  return lines.join('\n');
}
