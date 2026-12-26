import type { APIRoute } from 'astro';

// The Angular builds copy the same manifest and its icons into their locale directories.
/* eslint-disable @nx/enforce-module-boundaries */
import manifestSource from '../../../../../assets/brand/site.webmanifest?raw';
import normal192 from '../../../../../assets/brand/icon-192.png?url';
import normal512 from '../../../../../assets/brand/icon-512.png?url';
import maskable192 from '../../../../../assets/brand/icon-maskable-192.png?url';
import maskable512 from '../../../../../assets/brand/icon-maskable-512.png?url';
/* eslint-enable @nx/enforce-module-boundaries */

const iconUrls = new Map([
  ['icon-192.png', normal192],
  ['icon-512.png', normal512],
  ['icon-maskable-192.png', maskable192],
  ['icon-maskable-512.png', maskable512],
]);

export const prerender = true;

export const GET: APIRoute = () => {
  const manifest = JSON.parse(manifestSource) as { icons: { src: string }[] };

  for (const icon of manifest.icons) {
    const url = iconUrls.get(icon.src);

    if (!url) {
      throw new Error(`Missing website manifest icon: ${icon.src}`);
    }

    icon.src = url;
  }

  return new Response(JSON.stringify(manifest), { headers: { 'content-type': 'application/manifest+json' } });
};
