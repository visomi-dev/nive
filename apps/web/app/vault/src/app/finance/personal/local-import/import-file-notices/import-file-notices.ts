import { Component, input } from '@angular/core';

import type { InvoiceNotice } from '../local-invoices';

@Component({
  selector: 'app-import-file-notices',
  template: `
    <div role="status" class="workspace-form-card grid gap-1 wrap-anywhere">
      <p class="font-semibold" i18n="@@importExcludedFiles">Files left out</p>

      <ul class="list-disc space-y-1 ps-5 text-sm">
        @for (notice of notices(); track $index) {
          <li>
            <span class="font-semibold">{{ notice.fileName }}</span> · {{ notice.message }}
          </li>
        }
      </ul>
    </div>
  `,
})
export class ImportFileNotices {
  readonly notices = input.required<readonly InvoiceNotice[]>();
}
