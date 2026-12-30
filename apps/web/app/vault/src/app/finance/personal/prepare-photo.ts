const maxSide = 2048;
const jpegType = 'image/jpeg';
const jpegQuality = 0.82;
const heicBrands = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs']);

export type PreparedPhoto = { status: 'jpeg'; bytes: Blob } | { status: 'unreadable_image' | 'unsupported_heic' };

async function isHeic(photo: File) {
  if (/^image\/hei[cf](?:-sequence)?$/i.test(photo.type) || /\.hei[cf]$/i.test(photo.name)) {
    return true;
  }

  const bytes = await photo.slice(0, 64).arrayBuffer();
  const header = new DataView(bytes);

  if (header.byteLength < 16 || header.getUint32(4) !== 0x66747970) {
    return false;
  }

  const end = Math.min(header.getUint32(0), header.byteLength);

  for (let index = 8; index + 4 <= end; index += index === 8 ? 8 : 4) {
    const brand = String.fromCharCode(...new Uint8Array(header.buffer, index, 4));

    if (heicBrands.has(brand)) {
      return true;
    }
  }

  return false;
}

async function decodePhoto(url: string): Promise<HTMLImageElement | undefined> {
  const image = new Image();

  image.src = url;

  try {
    await image.decode();

    return image.naturalWidth > 0 && image.naturalHeight > 0 ? image : undefined;
  } catch {
    return undefined;
  }
}

async function stripJpegMetadata(jpeg: Blob): Promise<Blob | undefined> {
  const bytes = await jpeg.arrayBuffer();
  const header = new DataView(bytes);

  if (header.byteLength < 4 || header.getUint16(0) !== 0xffd8) {
    return undefined;
  }

  const parts: Blob[] = [];
  let keepFrom = 0;

  // The canvas encoder places its optional application and comment segments before the first scan.
  for (let offset = 2; offset + 4 <= header.byteLength;) {
    const marker = header.getUint16(offset);
    const size = header.getUint16(offset + 2);
    const next = offset + 2 + size;

    if (marker < 0xffc0 || size < 2 || next > header.byteLength) {
      return undefined;
    }

    if (marker === 0xffda) {
      parts.push(jpeg.slice(keepFrom));

      return new Blob(parts, { type: jpegType });
    }

    if ((marker >= 0xffe0 && marker <= 0xffef) || marker === 0xfffe) {
      parts.push(jpeg.slice(keepFrom, offset));
      keepFrom = next;
    }

    offset = next;
  }

  return undefined;
}

export async function preparePhoto(photo: File): Promise<PreparedPhoto> {
  let url: string | undefined;

  try {
    url = URL.createObjectURL(photo);

    const image = await decodePhoto(url);

    if (!image) {
      const heic = await isHeic(photo);

      return { status: heic ? 'unsupported_heic' : 'unreadable_image' };
    }

    const canvas = document.createElement('canvas');
    const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight));

    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d', { alpha: false });

    if (!context) {
      return { status: 'unreadable_image' };
    }

    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    // The native image decoder applies orientation before the fresh JPEG is encoded.
    context.drawImage(image, 0, 0, canvas.width, canvas.height);

    const jpeg = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, jpegType, jpegQuality));

    if (jpeg?.type !== jpegType) {
      return { status: 'unreadable_image' };
    }

    const bytes = await stripJpegMetadata(jpeg);

    return bytes ? { status: 'jpeg', bytes } : { status: 'unreadable_image' };
  } catch {
    return { status: 'unreadable_image' };
  } finally {
    if (url) {
      URL.revokeObjectURL(url);
    }
  }
}
