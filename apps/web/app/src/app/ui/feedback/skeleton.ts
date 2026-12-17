import { Directive } from '@angular/core';

import { skeleton } from '@visomi-stack/web-frontend-ui';

@Directive({
  selector: '[appUI=skeleton]',
  host: { '[class]': 'classes', 'aria-hidden': 'true' },
})
export class Skeleton {
  protected readonly classes = skeleton.classes();
}
