import { z } from 'zod';

import { currency as currencyCode, formatMoney, parseMoney, positiveMinor, type Currency } from './accounts';
import { maxCfdiAllocations, ownerRfc, type cfdiEvidence } from './cfdi-evidence';
import {
  exactItemUnitPrice,
  expenseItem,
  expenseItemMoney,
  maxExpenseItemNameLength,
  maxExpenseItems,
  type ExpenseItem,
} from './expense-items';
import { importSource } from './import-evidence';
import type { ImportRow } from './imports';

// The browser Document and xmldom both implement this standard DOM subset.
type XmlNode = {
  readonly nodeType: number;
};

type XmlElement = XmlNode & {
  readonly childNodes: ArrayLike<XmlNode>;
  readonly namespaceURI: string | null;
  readonly localName: string | null;
  getAttribute: (name: string) => string | null;
};

type XmlDocument = {
  readonly documentElement: XmlElement | null;
  readonly doctype: XmlNode | null;
  getElementsByTagNameNS: (namespace: string, name: string) => ArrayLike<XmlElement>;
};

const stampNamespace = 'http://www.sat.gob.mx/TimbreFiscalDigital';
const versions = {
  '4.0': { invoice: 'http://www.sat.gob.mx/cfd/4', payments: 'http://www.sat.gob.mx/Pagos20', paymentVersion: '2.0' },
  '3.3': { invoice: 'http://www.sat.gob.mx/cfd/3', payments: 'http://www.sat.gob.mx/Pagos', paymentVersion: '1.0' },
};

const attribute = (node: XmlElement | undefined, ...names: string[]) =>
  names.map((name) => node?.getAttribute(name)).find((value) => value != null && value !== '') ?? '';
const date = (raw: string) =>
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(raw)
    ? (z.iso.date().safeParse(raw.slice(0, 10)).data ?? null)
    : null;
const uuid = (raw: string) => z.uuid().safeParse(raw.toLowerCase()).data;
const code = (raw: string) => currencyCode.safeParse(raw).data ?? null;

const invoiceType = ['TipoDeComprobante', 'tipoDeComprobante'] as const;
const invoiceMethod = ['MetodoPago', 'metodoPago', 'MetodoDePago', 'metodoDePago'] as const;

const invoiceFields = {
  date: (node: XmlElement) => date(attribute(node, 'Fecha', 'fecha')),
  currency: (node: XmlElement) => code(attribute(node, 'Moneda', 'moneda')),
  total: (node: XmlElement) => attribute(node, 'Total', 'total'),
};

const paymentFields = {
  date: (node: XmlElement) => date(attribute(node, 'FechaPago')),
  invoice: (node: XmlElement) => uuid(attribute(node, 'IdDocumento')) ?? null,
  currency: (node: XmlElement) => code(attribute(node, 'MonedaDR')),
  paid: (node: XmlElement) => attribute(node, 'ImpPagado'),
};

function children(node: XmlElement, namespace: string, name: string): XmlElement[] {
  const matches: XmlElement[] = [];

  for (let index = 0; index < node.childNodes.length; index++) {
    const element = node.childNodes[index] as XmlElement;

    if (element.nodeType === 1 && element.namespaceURI === namespace && element.localName === name) {
      matches.push(element);
    }
  }

  return matches;
}

function minor(raw: string, currency: Currency | null) {
  if (!currency) {
    return null;
  }

  // SAT permits extra fractional zeroes. Removing them preserves the exact value.
  const decimal = raw.includes('.') ? raw.replace(/0+$/, '').replace(/\.$/, '') : raw;

  try {
    return positiveMinor.safeParse(parseMoney(decimal, currency)).data ?? null;
  } catch {
    return null;
  }
}

function parseInvoice(text: string, parseXml: (text: string) => XmlDocument) {
  if (/<!\s*(?:DOCTYPE|ENTITY)/i.test(text)) {
    throw new Error('file_xml_invalid');
  }

  const document = parseXml(text);
  const root = document.documentElement;

  if (
    !root ||
    document.doctype ||
    document.getElementsByTagNameNS('http://www.mozilla.org/newlayout/xml/parsererror.xml', 'parsererror').length
  ) {
    throw new Error('file_xml_invalid');
  }

  const version = attribute(root, 'Version', 'version');

  if (
    (version !== '4.0' && version !== '3.3') ||
    root.localName !== 'Comprobante' ||
    root.namespaceURI !== versions[version].invoice
  ) {
    throw new Error('file_cfdi_invalid');
  }

  return { root, version } as const;
}

function parties(root: XmlElement, namespace: string, configuredRfc?: string | null) {
  const party = (tag: string) => {
    const nodes = children(root, namespace, tag);
    const rfc = nodes.length === 1 ? ownerRfc.safeParse(attribute(nodes[0], 'Rfc', 'rfc')).data : undefined;
    const name = attribute(nodes[0], 'Nombre', 'nombre').trim();

    return rfc ? { rfc, ...(name && name.length <= 140 && { name }) } : undefined;
  };
  const owner = ownerRfc.safeParse(configuredRfc).data;
  const emisor = party('Emisor');
  const receptor = party('Receptor');

  if (!owner || !emisor || !receptor || emisor.rfc === receptor.rfc) {
    return;
  }

  if (owner === emisor.rfc) {
    return { side: 'issued', counterparty: receptor } as const;
  }

  return owner === receptor.rfc ? ({ side: 'received', counterparty: emisor } as const) : undefined;
}

type PaymentEvidence = Extract<z.infer<typeof cfdiEvidence>, { type: 'payment' }>;

function paymentReference(payment: XmlElement, folio: string, singlePayment: boolean) {
  const raw = attribute(payment, 'NumOperacion') || (singlePayment ? folio : '');
  const operationReference = importSource.shape.reference.safeParse(raw).data;

  if (operationReference) {
    return { operationReference };
  }

  return raw || folio ? { unmatchableReference: true as const } : {};
}

function paymentRows(
  complements: XmlElement[],
  version: keyof typeof versions,
  source: ImportRow['source'],
  counterparty: PaymentEvidence['counterparty'],
  folio: string,
): ImportRow[] {
  const { payments, paymentVersion } = versions[version];
  const groups = complements.flatMap((node) => children(node, payments, 'Pagos'));

  if (groups.length !== 1 || attribute(groups[0], 'Version', 'version') !== paymentVersion) {
    throw new Error('file_cfdi_invalid');
  }

  const entries = children(groups[0], payments, 'Pago');

  if (!entries.length) {
    throw new Error('file_cfdi_invalid');
  }

  let allocationCount = 0;

  return entries.map((payment) => {
    const related = children(payment, payments, 'DoctoRelacionado');
    // Keep the original file locator at the first allocation of each payment.
    const row = allocationCount + 1;

    allocationCount += related.length;

    if (!related.length) {
      throw new Error('file_cfdi_invalid');
    }

    if (allocationCount > maxCfdiAllocations) {
      throw new Error('file_cfdi_allocations_limit');
    }

    const allocations = related.map((document) => {
      const currency = paymentFields.currency(document);

      return {
        invoice: paymentFields.invoice(document),
        currency,
        amountMinor: minor(paymentFields.paid(document), currency),
      };
    });
    const paymentCurrency = attribute(payment, 'MonedaP');
    const currency = code(paymentCurrency);
    const unsupportedCurrency =
      (paymentCurrency && !currency) ||
      related.some((document, index) => attribute(document, 'MonedaDR') && !allocations[index].currency);
    const amountMinor = minor(attribute(payment, 'Monto'), currency);
    const paidOn = paymentFields.date(payment);

    return {
      source: { ...source, row },
      cfdi: {
        type: 'payment',
        allocations,
        ...(counterparty && { counterparty }),
        ...paymentReference(payment, folio, entries.length === 1),
        ...(unsupportedCurrency && { unsupportedCurrency: true }),
      },
      date: paidOn,
      kind: null,
      currency,
      amountMinor,
      category: null,
      note: '',
      needsReview:
        !source.reference ||
        !currency ||
        !amountMinor ||
        !paidOn ||
        !counterparty ||
        allocations.some((allocation) => !allocation.invoice || !allocation.currency || !allocation.amountMinor),
    };
  });
}

type InvoiceSide = NonNullable<ReturnType<typeof parties>>['side'];

function invoiceKind(type: string, side?: InvoiceSide): ImportRow['kind'] {
  if (!side || (type === 'N' && side !== 'received')) {
    return null;
  }

  if (type === 'N') {
    return 'income';
  }

  return (side === 'issued') === (type === 'I') ? 'income' : 'expense';
}

// SAT concept amounts have up to six decimals. Keep millionths until allocating minor units.
function millionths(raw: string): bigint {
  if (!/^\d{1,18}(?:\.\d{1,6})?$/.test(raw)) {
    throw new Error('file_cfdi_item_amount');
  }

  const [whole, fraction = ''] = raw.split('.');

  return BigInt(whole + fraction.padEnd(6, '0'));
}

function conceptAmount(node: XmlElement, namespace: string): bigint {
  let amount = millionths(attribute(node, 'Importe')) - millionths(attribute(node, 'Descuento') || '0');

  const taxes = children(node, namespace, 'Impuestos');
  const transferred = taxes
    .flatMap((tax) => children(tax, namespace, 'Traslados'))
    .flatMap((group) => children(group, namespace, 'Traslado'));
  const withheld = taxes
    .flatMap((tax) => children(tax, namespace, 'Retenciones'))
    .flatMap((group) => children(group, namespace, 'Retencion'));

  for (const entry of transferred) {
    if (attribute(entry, 'TipoFactor') !== 'Exento') {
      amount += millionths(attribute(entry, 'Importe'));
    }
  }

  for (const entry of withheld) {
    amount -= millionths(attribute(entry, 'Importe'));
  }

  if (amount < 0n) {
    throw new Error('file_cfdi_item_amount');
  }

  return amount;
}

// When one line cannot absorb rounding, prefer the lines closest to the next minor unit.
function distributeConceptRounding(items: ExpenseItem[], exact: bigint[], unit: bigint, target: bigint): void {
  const fractions = exact.map((amount, index) => ({ index, floor: amount / unit, fraction: amount % unit }));
  let remaining = target - fractions.reduce((sum, { floor }) => sum + floor, 0n);

  fractions.sort((left, right) => {
    if (left.fraction === right.fraction) {
      return left.index - right.index;
    }

    return left.fraction > right.fraction ? -1 : 1;
  });

  for (const { index, floor } of fractions) {
    const extra = remaining > 0n ? 1n : 0n;

    items[index].amountMinor = expenseItemMoney.parse((floor + extra).toString());
    remaining -= extra;
  }

  if (remaining !== 0n) {
    throw new Error('file_cfdi_item_amount');
  }
}

function conceptItems(
  concepts: XmlElement[],
  namespace: string,
  currency: Currency,
  totalMinor: string,
): Pick<ImportRow, 'items' | 'itemizationIssue'> {
  if (concepts.length > maxExpenseItems) {
    return { itemizationIssue: 'too_many_items' };
  }

  const minorUnit = millionths(formatMoney('1', currency));
  let exactTotal = 0n;
  let roundedTotal = 0n;
  let largest = 0;
  let largestAmount = 0n;
  const exactAmounts: bigint[] = [];

  try {
    const items = concepts.map((concept, index): ExpenseItem => {
      const amount = conceptAmount(concept, namespace);
      const rounded = (amount + minorUnit / 2n) / minorUnit;
      const rawQuantity = attribute(concept, 'Cantidad');
      const quantity = rawQuantity.includes('.') ? rawQuantity.replace(/0+$/, '').replace(/\.$/, '') : rawQuantity;
      const name = attribute(concept, 'Descripcion', 'descripcion')
        .replaceAll(/[\p{Cc}\p{Cs}]/gu, ' ')
        .trim()
        .slice(0, maxExpenseItemNameLength)
        .replace(/[\p{Cs}]$/u, '');

      if (index === 0 || rounded > largestAmount) {
        largest = index;
        largestAmount = rounded;
      }

      exactAmounts.push(amount);
      exactTotal += amount;
      roundedTotal += rounded;

      return expenseItem.parse({ name, quantity, amountMinor: rounded.toString() });
    });

    const total = BigInt(totalMinor);
    const rawDifference = total * minorUnit - exactTotal;

    // A document may round its subtotal and taxes separately. Allow one minor unit
    // when the concept amounts contain sub-minor precision.
    const fractional = exactAmounts.some((amount) => amount % minorUnit !== 0n);
    const documentRounding =
      rawDifference === 0n || (fractional && rawDifference >= -minorUnit && rawDifference <= minorUnit);

    if (rawDifference < 0n && !documentRounding) {
      return { itemizationIssue: 'items_total' };
    }

    const target = documentRounding ? total : (exactTotal + minorUnit / 2n) / minorUnit;
    const difference = target - roundedTotal;

    if (documentRounding && difference !== 0n) {
      const adjusted = expenseItemMoney.safeParse((largestAmount + difference).toString());

      if (adjusted.success) {
        items[largest].amountMinor = adjusted.data;
      } else {
        distributeConceptRounding(items, exactAmounts, minorUnit, target);
      }
    } else if (difference < 0n) {
      distributeConceptRounding(items, exactAmounts, minorUnit, target);
    }

    return {
      items: items.map((item) => {
        const unitPriceMinor = exactItemUnitPrice(item);

        return { ...item, ...(unitPriceMinor !== undefined && { unitPriceMinor }) };
      }),
    };
  } catch {
    return { itemizationIssue: 'invalid_items' };
  }
}

function invoiceItemization(
  concepts: XmlElement[],
  namespace: string,
  {
    kind,
    type,
    method,
    currency,
    amountMinor,
  }: Pick<ImportRow, 'kind' | 'currency' | 'amountMinor'> & { type: string; method: string },
) {
  return kind === 'expense' && type === 'I' && method === 'PUE' && currency && amountMinor && concepts.length
    ? conceptItems(concepts, namespace, currency, amountMinor)
    : {};
}

function invoiceRow(
  root: XmlElement,
  namespace: string,
  type: string,
  side: InvoiceSide | undefined,
  source: ImportRow['source'],
): { rows: ImportRow[]; clippedDescription?: true } {
  const kind = invoiceKind(type, side);
  const method = attribute(root, ...invoiceMethod);
  const currency = invoiceFields.currency(root);
  const amountMinor = minor(invoiceFields.total(root), currency);
  const invoiceDate = invoiceFields.date(root);
  const concepts = children(root, namespace, 'Conceptos').flatMap((node) => children(node, namespace, 'Concepto'));
  const itemization = invoiceItemization(concepts, namespace, { kind, type, method, currency, amountMinor });
  const descriptions = (itemization.items ? concepts.slice(0, 1) : concepts)
    .map((node) => attribute(node, 'Descripcion', 'descripcion').trim())
    .filter(Boolean);
  const description = descriptions.join(' · ');

  const paymentMethodKnown = method === 'PUE' || method === 'PPD' || type === 'N';

  const row: ImportRow = {
    source: { ...source, row: 1 },
    ...(paymentMethodKnown && { cfdi: { type: method === 'PPD' ? 'pending' : 'standalone' } }),
    kind,
    date: invoiceDate,
    currency,
    amountMinor,
    category: null,
    note: description.slice(0, 140),
    ...itemization,
    needsReview: !source.reference || !kind || !invoiceDate || !amountMinor || !paymentMethodKnown,
  };

  return { rows: [row], ...(description.length > 140 && { clippedDescription: true }) };
}

export function readImportCfdi(
  text: string,
  parseXml: (text: string) => XmlDocument,
  configuredRfc?: string | null,
): { rows: ImportRow[]; skipped: number; clippedDescription?: true } {
  const { root, version } = parseInvoice(text, parseXml);
  const namespace = versions[version].invoice;
  const type = attribute(root, ...invoiceType);

  if (type === 'T') {
    return { rows: [], skipped: 1 };
  }

  if (!['I', 'E', 'N', 'P'].includes(type)) {
    throw new Error('file_cfdi_invalid');
  }

  const owner = parties(root, namespace, configuredRfc);
  const complements = children(root, namespace, 'Complemento');
  const stamps = complements.flatMap((node) => children(node, stampNamespace, 'TimbreFiscalDigital'));
  const reference = stamps.length === 1 ? uuid(attribute(stamps[0], 'UUID')) : undefined;
  const source = { format: 'cfdi' as const, ...(reference && { reference }) };

  const parsed =
    type === 'P'
      ? { rows: paymentRows(complements, version, source, owner?.counterparty, attribute(root, 'Folio', 'folio')) }
      : invoiceRow(root, namespace, type, owner?.side, source);

  return {
    ...parsed,
    rows: parsed.rows.map((row) => {
      if (!owner) {
        return { ...row, cfdiNeedsOwnerRfc: true };
      }

      return owner.side === 'received' && type === 'I' && row.kind === 'expense'
        ? { ...row, merchantIssuer: owner.counterparty }
        : row;
    }),
    skipped: 0,
  };
}
