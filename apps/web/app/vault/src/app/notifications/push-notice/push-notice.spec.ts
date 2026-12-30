import { readAppNotice, readAppOpen } from './push-notice';

const type = 'nive:notice';
const job = '7e83fb82-7a96-46df-88ef-fb48382d89ec';

it('accepts only known notice shapes and validates job link identifiers', () => {
  expect(readAppNotice({ type, kind: 'job-finished', job })).toEqual({ kind: 'job-finished', job });
  expect(readAppNotice({ type, kind: 'test' })).toEqual({ kind: 'test' });
  expect(readAppNotice({ type, kind: 'generic' })).toEqual({ kind: 'generic' });

  for (const value of [
    null,
    { type, kind: 'unknown' },
    { type, kind: 'job-waiting' },
    { type, kind: 'job-waiting', job: '../preferences' },
    { type, kind: 'job-waiting', job: `${job}\n` },
    { type, kind: 'test', job },
    { type, kind: 'job-finished', job, text: 'extra' },
  ]) {
    expect(readAppNotice(value)).toBeUndefined();
  }
});

it('accepts only open messages with a valid job identifier', () => {
  expect(readAppOpen({ type: 'nive:open', job: job.toUpperCase() })).toBe(job);

  for (const value of [
    null,
    [job],
    { type, job },
    { type: 'nive:open' },
    { type: 'nive:open', job: '/assistant/jobs/1' },
    { type: 'nive:open', job: `${job}\n` },
    { type: 'nive:open', job, kind: 'job-finished' },
  ]) {
    expect(readAppOpen(value)).toBeUndefined();
  }
});
