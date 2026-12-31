import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { preparePhoto } from './prepare-photo';

const decode = vi.fn<() => Promise<void>>();
const createObjectURL = vi.fn(() => 'blob:fixture');
const revokeObjectURL = vi.fn();
const drawImage = vi.fn();
const fillRect = vi.fn();

beforeEach(() => {
  decode.mockResolvedValue(undefined);
  vi.stubGlobal(
    'Image',
    class {
      readonly decode = decode;
      readonly naturalWidth = 1440;
      readonly naturalHeight = 2400;
    },
  );

  vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.each(['image/jpeg', 'image/heic'])('re-encodes decoded %s pixels and releases the object URL', async (type) => {
  const original = new File(['synthetic'], 'receipt', { type });
  const encoded = new Uint8Array([0xff, 0xd8, 0xff, 0xe2, 0, 3, 1, 0xff, 0xda, 0, 2, 0xff, 0xd9]);
  const jpeg = new Blob([encoded], { type: 'image/jpeg' });

  Object.defineProperty(jpeg, 'arrayBuffer', { value: async () => encoded.buffer });

  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage,
    fillRect,
  } as unknown as CanvasRenderingContext2D);
  const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) => callback(jpeg));

  const result = await preparePhoto(original);

  if (result.status !== 'jpeg') {
    throw new Error('fixture_jpeg_expected');
  }

  expect(result.bytes.type).toBe('image/jpeg');
  expect(result.bytes.size).toBe(8);

  expect(createObjectURL).toHaveBeenCalledWith(original);
  expect(fillRect).toHaveBeenCalledWith(0, 0, 1229, 2048);
  expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 1229, 2048);
  expect(encode).toHaveBeenCalledWith(expect.any(Function), 'image/jpeg', 0.82);
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:fixture');
});

it.each([
  ['image/jpeg', 'receipt.jpg', 'unreadable_image'],
  ['image/heic', 'receipt', 'unsupported_heic'],
  ['', 'receipt.HEIF', 'unsupported_heic'],
])('returns a controlled code when decoding fails for %s %s', async (type, name, status) => {
  decode.mockRejectedValue(new Error());

  await expect(preparePhoto(new File(['invalid'], name, { type }))).resolves.toEqual({ status });

  expect(revokeObjectURL).toHaveBeenCalledWith('blob:fixture');
});

it('identifies HEIC from compatible brands when no type or extension is available', async () => {
  decode.mockRejectedValue(new Error());
  const file = new File([], 'receipt');

  vi.spyOn(file, 'slice').mockReturnValue({
    arrayBuffer: async () =>
      new Uint8Array([0, 0, 0, 20, 102, 116, 121, 112, 109, 105, 102, 49, 0, 0, 0, 0, 104, 101, 105, 99]).buffer,
  } as Blob);

  await expect(preparePhoto(file)).resolves.toEqual({ status: 'unsupported_heic' });
});
