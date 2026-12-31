import type { AssistantModel, ModelRequest, ModelResponse } from './model';

export type ScriptedStep = ModelResponse | ((request: ModelRequest) => ModelResponse | Promise<ModelResponse>);

export function createScriptedModel(script: readonly ScriptedStep[]): AssistantModel {
  let index = 0;

  return {
    call: async (request) => {
      request.signal.throwIfAborted();
      const step = script[index++];

      if (!step) {
        throw new Error('assistant_model_script_exhausted');
      }

      return typeof step === 'function' ? step(request) : step;
    },
  };
}
