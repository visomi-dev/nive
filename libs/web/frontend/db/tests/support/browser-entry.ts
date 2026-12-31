import { assistantJobKeyObjectId } from '@nive/assistant-job-format';
import * as contracts from '@visomi-stack/shared-db';

import * as runtime from '../../src/index';
import * as storage from '../../src/storage';

import { sealJobKeyFixture } from './assistant-job-key';
import type { FixtureWindow } from './browser';

(globalThis as FixtureWindow).fixtureModules = {
  api: { ...runtime, ...storage },
  contracts,
  sealJobKeyFixture,
  assistantJobKeyObjectId,
};
