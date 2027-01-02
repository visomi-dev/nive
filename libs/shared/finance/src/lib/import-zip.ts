import { Inflate } from 'fflate';

type ZipOptions = { entries: number; expandedBytes: number; allowInvalidNames?: boolean };
type ZipEntry = {
  name: string;
  size: number;
  crc32: number;
  directory: boolean;
  symlink: boolean;
  read: () => Uint8Array;
};

function invalidZip(): never {
  throw new Error('zip_invalid');
}

function endOfDirectory(view: DataView) {
  // A ZIP may end with a comment of up to 65,535 bytes.
  for (let at = view.byteLength - 22; at >= Math.max(0, view.byteLength - 65_557); at--) {
    if (view.getUint32(at, true) === 0x06054b50 && at + 22 + view.getUint16(at + 20, true) === view.byteLength) {
      return at;
    }
  }

  return invalidZip();
}

function extractEntry(data: Uint8Array, size: number, compression: number) {
  if (compression === 0 && data.length === size) {
    return data;
  }

  if (compression !== 8 || !data.length) {
    return invalidZip();
  }

  let written = 0;
  const output = new Uint8Array(size);
  const inflater = new Inflate((chunk) => {
    if (written + chunk.length > output.length) {
      invalidZip();
    }

    output.set(chunk, written);
    written += chunk.length;
  });

  // Bound the output produced between callbacks, even with a false size in the directory.
  const chunkSize = 1024;

  for (let offset = 0; offset < data.length; offset += chunkSize) {
    inflater.push(data.subarray(offset, offset + chunkSize), offset + chunkSize >= data.length);
  }

  return written === size ? output : invalidZip();
}

const encrypted = 0x2041;

function localDataStart(view: DataView, local: number, directory: number) {
  if (local + 30 > directory || view.getUint32(local, true) !== 0x04034b50) {
    return;
  }

  if (view.getUint16(local + 6, true) & encrypted) {
    return invalidZip();
  }

  // Streaming writers may reserve ZIP64 sizes here. The central directory supplies the sizes and compression.
  return local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
}

function directoryEntry(
  view: DataView<ArrayBuffer>,
  header: number,
  directory: number,
  end: number,
  decoder: InstanceType<typeof TextDecoder>,
) {
  if (header + 46 > end || view.getUint32(header, true) !== 0x02014b50) {
    return invalidZip();
  }

  const flags = view.getUint16(header + 8, true);
  const compression = view.getUint16(header + 10, true);
  const crc32 = view.getUint32(header + 16, true);
  const compressed = view.getUint32(header + 20, true);
  const size = view.getUint32(header + 24, true);
  const nameLength = view.getUint16(header + 28, true);
  const nameStart = header + 46;
  const nameEnd = nameStart + nameLength;
  const extraEnd = nameEnd + view.getUint16(header + 30, true);
  const local = view.getUint32(header + 42, true);
  const next = extraEnd + view.getUint16(header + 32, true);

  if (
    next > end ||
    flags & encrypted ||
    view.getUint16(header + 34, true) !== 0 ||
    [compressed, size, local].includes(0xffffffff)
  ) {
    return invalidZip();
  }

  const start = localDataStart(view, local, directory);
  const name = decoder.decode(new Uint8Array(view.buffer, nameStart, nameLength));
  const attributes = view.getUint32(header + 38, true);
  const mode = (attributes >>> 16) & 0xf000;
  const entry: ZipEntry = {
    name,
    size,
    crc32,
    directory: [name.endsWith('/'), mode === 0x4000, Boolean(attributes & 0x10)].some(Boolean),
    symlink: mode === 0xa000,
    read: () => {
      if (start === undefined || start + compressed > directory) {
        return invalidZip();
      }

      return extractEntry(new Uint8Array(view.buffer, start, compressed), size, compression);
    },
  };

  return { entry, next };
}

export function readZipDirectory(bytes: ArrayBuffer, options: ZipOptions): ZipEntry[] {
  const view = new DataView(bytes);
  const end = endOfDirectory(view);
  const count = view.getUint16(end + 10, true);
  const directory = view.getUint32(end + 16, true);

  if (
    view.getUint32(end + 4, true) !== 0 ||
    view.getUint16(end + 8, true) !== count ||
    count === 0xffff ||
    directory + view.getUint32(end + 12, true) !== end
  ) {
    return invalidZip();
  }

  if (count > options.entries) {
    throw new Error('zip_entries_limit');
  }

  const decoder = new TextDecoder('utf-8', { fatal: !options.allowInvalidNames });
  const entries: ZipEntry[] = [];
  let expanded = 0;
  let at = directory;

  for (let index = 0; index < count; index++) {
    const { entry, next } = directoryEntry(view, at, directory, end, decoder);

    expanded += entry.size;

    if (expanded > options.expandedBytes) {
      throw new Error('zip_expanded_limit');
    }

    entries.push(entry);
    at = next;
  }

  return at === end ? entries : invalidZip();
}
