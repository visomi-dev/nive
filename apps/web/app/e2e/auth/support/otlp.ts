import { BinaryReader, WireType } from '@bufbuild/protobuf/wire';

const { Varint, Bit64, LengthDelimited: Bytes, Bit32 } = WireType;

type Field = number | Uint8Array;

function readMessage(input: Uint8Array, types: Record<number, WireType>, repeated?: number) {
  const reader = new BinaryReader(input);
  const fields = new Map<number, Field[]>();

  while (reader.pos < reader.len) {
    const [field, wire] = reader.tag();
    const previous = fields.get(field);

    if (types[field] !== wire || (previous && field !== repeated)) {
      throw new Error(`Unexpected OTLP field ${field}`);
    }

    const value = readers[wire]!(reader);

    if (previous) {
      previous.push(value);
    } else {
      fields.set(field, [value]);
    }
  }

  return {
    one: (field: number) => fields.get(field)?.[0],
    messages: (field: number) => (fields.get(field) ?? []).map(asBytes),
  };
}

const readers: Partial<Record<WireType, (reader: BinaryReader) => Field>> = {
  [Varint]: (reader) => Number(reader.int64()),
  [Bit64]: (reader) => reader.double(),
  [Bytes]: (reader) => reader.bytes(),
  [Bit32]: (reader) => reader.fixed32(),
};

function asBytes(value: Field | undefined): Uint8Array {
  if (!(value instanceof Uint8Array)) {
    throw new Error('Missing OTLP bytes');
  }

  return value;
}

const text = (value: Field | undefined) => new TextDecoder('utf-8', { fatal: true }).decode(asBytes(value));
const hex = (value: Field | undefined) => Buffer.from(asBytes(value)).toString('hex');

function attributes(entries: Uint8Array[]): Record<string, string | number> {
  const pairs = entries.map((entry): [string, string | number] => {
    const pair = readMessage(entry, { 1: Bytes, 2: Bytes });
    // The operational exporter allows scalar text and numbers. Reject other AnyValue variants.
    const value = readMessage(asBytes(pair.one(2)), { 1: Bytes, 3: Varint, 4: Bit64 });
    const values = [value.one(1), value.one(3), value.one(4)].filter((item) => item !== undefined);

    if (values.length !== 1) {
      throw new Error('Invalid OTLP attribute value');
    }

    return [text(pair.one(1)), typeof values[0] === 'number' ? values[0] : text(values[0])];
  });
  const result = Object.fromEntries(pairs);

  if (Object.keys(result).length !== pairs.length) {
    throw new Error('Duplicate OTLP attribute');
  }

  return result;
}

function decodeSpan(input: Uint8Array) {
  // Trace state, events, links and status messages are outside the operational policy.
  const span = readMessage(
    input,
    {
      1: Bytes,
      2: Bytes,
      4: Bytes,
      5: Bytes,
      6: Varint,
      7: Bit64,
      8: Bit64,
      9: Bytes,
      10: Varint,
      12: Varint,
      14: Varint,
      15: Bytes,
      16: Bit32,
    },
    9,
  );

  if (span.one(4) !== undefined && !/^[a-f\d]{16}$/.test(hex(span.one(4)))) {
    throw new Error('Invalid OTLP parent span ID');
  }

  if ([10, 12, 14].some((field) => (span.one(field) ?? 0) !== 0)) {
    throw new Error('OTLP span dropped telemetry');
  }

  const status = readMessage(asBytes(span.one(15)), { 3: Varint });

  if (![0, 1, 2].includes(Number(status.one(3) ?? 0))) {
    throw new Error('Invalid OTLP span status');
  }

  return {
    traceId: hex(span.one(1)),
    spanId: hex(span.one(2)),
    name: text(span.one(5)),
    attributes: attributes(span.messages(9)),
  };
}

// ExportTraceServiceRequest, ResourceSpans and ScopeSpans from opentelemetry-proto.
export function decodeTraceExport(input: Uint8Array) {
  const request = readMessage(input, { 1: Bytes }, 1);

  return request.messages(1).map((entry) => {
    const group = readMessage(entry, { 1: Bytes, 2: Bytes }, 2);
    const resource = readMessage(asBytes(group.one(1)), { 1: Bytes, 2: Varint }, 1);
    const scopes = group.messages(2).map((scopeEntry) => {
      const scopeGroup = readMessage(scopeEntry, { 1: Bytes, 2: Bytes }, 2);
      const scope = readMessage(asBytes(scopeGroup.one(1)), { 1: Bytes, 2: Bytes, 4: Varint });

      return {
        name: text(scope.one(1)),
        version: text(scope.one(2)),
        spans: scopeGroup.messages(2).map(decodeSpan),
      };
    });

    return { resource: attributes(resource.messages(1)), scopes };
  });
}
