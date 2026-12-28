import { AgentError, type AgentModel } from "../code/agent.js";

export const isBusy = (error: unknown) =>
  error instanceof AgentError && error.code === "unavailable";

// `onSend` comes first, so a request that it refuses is never sent.
export function counted(
  model: AgentModel,
  onSend: () => Promise<void>,
): AgentModel {
  return async (request) => {
    await onSend();
    return model(request);
  };
}

// Waits out a busy writer, one wait for each further try, and then lets the
// backup answer. Every other failure is passed straight on.
export function patient(
  writer: AgentModel,
  {
    waits,
    backup,
    sleep,
  }: {
    waits: number[];
    backup: AgentModel | null;
    sleep(ms: number): Promise<void>;
  },
): AgentModel {
  return async (request) => {
    for (let tried = 0; ; tried++) {
      try {
        return await writer(request);
      } catch (error) {
        request.signal.throwIfAborted();
        if (!isBusy(error)) throw error;
        if (tried >= waits.length) {
          if (!backup) throw error;
          return backup(request);
        }
      }
      await sleep(waits[tried]);
      request.signal.throwIfAborted();
    }
  };
}
