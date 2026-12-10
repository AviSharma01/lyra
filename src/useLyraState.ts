import { useSyncExternalStore } from "react";
import type { LyraState } from "./core/state";
import { core } from "./coreHost";

export function useLyraState(): LyraState {
  return useSyncExternalStore(core.subscribe, core.getState);
}
