import { Inflate, zipSync } from 'fflate';
// @ts-expect-error saxen does not ship TypeScript declarations.
import { Parser } from 'saxen';

export const maxWorkbookColumns = 64;
const maxWorkbookCells = 256_000;
const maxWorkbookGridCells = 1_000_000;
const maxWorkbookSheets = 16;
const maxExpandedBytes = 20 * 1024 * 1024;

function invalid(): never {
  throw new Error('file_table_invalid');
}

function endOfDirectory(view: DataView) {
  // A ZIP may end with a comment of up to 65,535 bytes.
  for (let at = view.byteLength - 22; at >= Math.max(0, view.byteLength - 65_557); at--) {
    if (view.getUint32(at, true) === 0x06054b50 && at + 22 + view.getUint16(at + 20, true) === view.byteLength) {
      return at;
    }
  }

  return invalid();
}

function extractEntry(data: Uint8Array, size: number, compression: number) {
  if (compression === 0 && data.length === size) {
    return data;
  }

  if (compression !== 8 || !data.length) {
    return invalid();
  }

  let written = 0;
  const output = new Uint8Array(size);
  const inflater = new Inflate((chunk) => {
    if (written + chunk.length > output.length) {
      invalid();
    }

    output.set(chunk, written);
    written += chunk.length;
  });

  // Bound the output produced between callbacks, even with a false size in the directory.
  const chunkSize = 1024;

  for (let offset = 0; offset < data.length; offset += chunkSize) {
    inflater.push(data.subarray(offset, offset + chunkSize), offset + chunkSize >= data.length);
  }

  return written === size ? output : invalid();
}

function cellAddress(address: string, maxRows: number) {
  const match = /^([A-Z]{1,2})([1-9]\d{0,4})$/.exec(address);

  if (!match) {
    return invalid();
  }

  const column = [...match[1]].reduce((value, letter) => value * 26 + letter.charCodeAt(0) - 64, 0);
  const row = Number(match[2]);

  if (column > maxWorkbookColumns || row > maxRows) {
    return invalid();
  }

  return { row, column };
}

const localName = (name: string) => name.slice(name.lastIndexOf(':') + 1);

function reference(attributes: Record<string, string>, name: string) {
  const refs = Object.entries(attributes).filter(([key]) => localName(key) === name);

  return refs.length > 1 ? invalid() : refs[0]?.[1];
}

function checkDimension(ref: string | undefined, decode: (value: string) => string, maxRows: number) {
  const range = ref && decode(ref).split(':');

  if (!range || range.length > 2) {
    invalid();
  }

  range.forEach((address) => cellAddress(address, maxRows));
}

function checkWorkbookXml(text: string, workbook: boolean, maxRows: number) {
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) {
    return invalid();
  }

  const parser = new Parser() as {
    on: {
      (event: 'error' | 'warn', handler: () => never): void;
      (
        event: 'openTag',
        handler: (name: string, attributes: () => Record<string, string>, decode: (value: string) => string) => void,
      ): void;
      (event: 'closeTag', handler: (name: string) => void): void;
    };
    parse: (xml: string) => void;
  };
  let sheets = 0;
  let cells = 0;
  let rows = 0;
  let lastRow = 0;
  let lastColumn = 0;
  let seenSheet = false;
  let inSheet = false;
  let inRow = false;
  let row = 0;
  let previousRow = 0;
  let cellRow = 0;
  let column = 0;

  function checkCell(address?: string) {
    if (address) {
      const cell = cellAddress(address, maxRows);

      row ||= cell.row;
      cellRow = cell.row;
      column = cell.column;
    } else {
      row ||= previousRow + 1;
      column = cellRow === row ? column + 1 : 1;
      cellRow = row;

      if (row > maxRows || column > maxWorkbookColumns) {
        invalid();
      }
    }

    lastRow = Math.max(lastRow, cellRow);
    lastColumn = Math.max(lastColumn, column);
  }

  parser.on('error', invalid);
  parser.on('warn', invalid);

  function checkSheetTag(tag: string) {
    if (tag === 'sheet' && workbook && ++sheets > maxWorkbookSheets) {
      invalid();
    }

    if (!(tag === 'sheetData')) {
      return;
    }

    if (seenSheet) {
      invalid();
    }

    seenSheet = inSheet = true;
  }

  parser.on('openTag', (name, attributes, decode) => {
    const tag = localName(name);

    checkSheetTag(tag);

    if (!seenSheet && (tag === 'row' || tag === 'c')) {
      return;
    }

    switch (tag) {
      case 'dimension':
        checkDimension(reference(attributes(), 'ref'), decode, maxRows);
        break;
      case 'row': {
        // The reader continues processing row and cell tags after the first sheetData.
        if (!inSheet || inRow || ++rows > maxRows) {
          invalid();
        }

        const address = reference(attributes(), 'r');

        row = address ? cellAddress(`A${decode(address)}`, maxRows).row : 0;
        inRow = true;
        break;
      }
      case 'c': {
        if (!inRow || ++cells > maxWorkbookCells) {
          invalid();
        }

        const address = reference(attributes(), 'r');

        checkCell(address && decode(address));
        break;
      }
    }
  });
  parser.on('closeTag', (name) => {
    if (localName(name) === 'row' && inRow) {
      previousRow = row || previousRow + 1;
      inRow = false;

      if (previousRow > maxRows) {
        invalid();
      }
    }

    if (localName(name) === 'sheetData') {
      inSheet = false;
    }
  });
  parser.parse(text);

  return { cells, gridCells: lastRow * lastColumn };
}

function readDirectory(view: DataView) {
  const end = endOfDirectory(view);
  const entries = view.getUint16(end + 10, true);
  const directory = view.getUint32(end + 16, true);

  if (
    view.getUint32(end + 4, true) !== 0 ||
    view.getUint16(end + 8, true) !== entries ||
    entries > 256 ||
    directory + view.getUint32(end + 12, true) !== end
  ) {
    return invalid();
  }

  return { end, entries, directory };
}

export function checkedWorkbookArchive(bytes: ArrayBuffer, maxRows: number): Uint8Array {
  const view = new DataView(bytes);
  const { end, entries, directory } = readDirectory(view);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const files = new Map<string, Uint8Array>();
  let expanded = 0;
  let at = directory;

  for (let index = 0; index < entries; index++) {
    if (at + 46 > end || view.getUint32(at, true) !== 0x02014b50) {
      return invalid();
    }

    const compression = view.getUint16(at + 10, true);
    const compressed = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    const nameStart = at + 46;
    const nameEnd = nameStart + nameLength;

    at = nameEnd + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);

    if (at > end || local + 30 > directory || view.getUint32(local, true) !== 0x04034b50) {
      return invalid();
    }

    const name = decoder.decode(new Uint8Array(bytes, nameStart, nameLength));
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);

    if (files.has(name) || start + compressed > directory || size > maxExpandedBytes - expanded) {
      return invalid();
    }

    const data = extractEntry(new Uint8Array(bytes, start, compressed), size, compression);

    expanded += data.byteLength;
    files.set(name, data);
  }

  if (at !== end) {
    return invalid();
  }

  const xmlFiles = [...files].filter(([name]) => name.endsWith('.xml') || name.endsWith('.xml.rels'));

  let totalCells = 0;
  let totalGridCells = 0;

  for (const [name, data] of xmlFiles) {
    const { cells, gridCells } = checkWorkbookXml(decoder.decode(data), name === 'xl/workbook.xml', maxRows);

    totalCells += cells;
    totalGridCells += gridCells;

    if (totalCells > maxWorkbookCells || totalGridCells > maxWorkbookGridCells) {
      invalid();
    }
  }

  // Pass the reader the same entries and bytes we checked, with known sizes.
  return zipSync(Object.fromEntries(xmlFiles), { level: 0 });
}
