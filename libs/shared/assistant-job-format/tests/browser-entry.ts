import { checkVectors } from './vectors';

Object.assign(globalThis, { checkAssistantJobVectors: () => checkVectors(globalThis.crypto) });
