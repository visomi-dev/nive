import { TestBed } from '@angular/core/testing';

import { LineChart } from './line-chart';

it('preserves comparison styling when the primary series is empty', async () => {
  const fixture = TestBed.createComponent(LineChart);

  fixture.componentRef.setInput('labelled-by', 'synthetic-chart');
  fixture.componentRef.setInput('values', []);
  fixture.componentRef.setInput('comparison', [1, null, 2]);

  await fixture.whenStable();

  const chart = fixture.nativeElement as HTMLElement;
  const segments = [...chart.querySelectorAll('polyline')];

  expect(segments.map((segment) => segment.getAttribute('stroke-dasharray'))).toEqual(['4 3', '4 3']);
  expect(chart.querySelectorAll('rect')).toHaveLength(2);
  expect(chart.querySelectorAll('circle')).toHaveLength(0);
});
