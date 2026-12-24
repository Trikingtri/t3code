import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../rpc/atomRegistry";

export interface SavedThreadHandoff {
  readonly markdown: string;
  readonly estimatedTokens: number;
  readonly savedAt: number;
}

interface FreshSessionArmEntry {
  readonly armedAt: number;
  readonly includeSavedHandoff: boolean;
}

const HANDOFF_STORAGE_PREFIX = "t3code:thread-handoff:";

/** Threads whose next message starts a fresh provider session, keyed by thread. */
const freshSessionArmsAtom = Atom.make<Readonly<Record<string, FreshSessionArmEntry>>>({}).pipe(
  Atom.keepAlive,
);

/** Compact handoff briefs saved per thread for `/handoff`, `/handoff new`, and `/handoff resume`. */
const savedHandoffsAtom = Atom.make<Readonly<Record<string, SavedThreadHandoff>>>({}).pipe(
  Atom.keepAlive,
);

function readPersistedHandoff(threadKey: string): SavedThreadHandoff | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(`${HANDOFF_STORAGE_PREFIX}${threadKey}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedThreadHandoff>;
    if (
      typeof parsed.markdown === "string" &&
      parsed.markdown.trim().length > 0 &&
      typeof parsed.estimatedTokens === "number" &&
      typeof parsed.savedAt === "number"
    ) {
      return {
        markdown: parsed.markdown,
        estimatedTokens: parsed.estimatedTokens,
        savedAt: parsed.savedAt,
      };
    }
  } catch {
    // Ignore storage read errors in restricted environments.
  }
  return null;
}

function persistHandoff(threadKey: string, handoff: SavedThreadHandoff): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(`${HANDOFF_STORAGE_PREFIX}${threadKey}`, JSON.stringify(handoff));
  } catch {
    // Ignore storage quota errors; in-memory atom still holds the brief.
  }
}

export function saveThreadHandoff(
  threadKey: string,
  handoff: { readonly markdown: string; readonly estimatedTokens: number },
): SavedThreadHandoff {
  const entry: SavedThreadHandoff = {
    markdown: handoff.markdown,
    estimatedTokens: handoff.estimatedTokens,
    savedAt: Date.now(),
  };
  appAtomRegistry.set(savedHandoffsAtom, {
    ...appAtomRegistry.get(savedHandoffsAtom),
    [threadKey]: entry,
  });
  persistHandoff(threadKey, entry);
  return entry;
}

export function readThreadHandoff(threadKey: string): SavedThreadHandoff | null {
  const inMemory = appAtomRegistry.get(savedHandoffsAtom)[threadKey];
  if (inMemory) return inMemory;
  const persisted = readPersistedHandoff(threadKey);
  if (persisted) {
    appAtomRegistry.set(savedHandoffsAtom, {
      ...appAtomRegistry.get(savedHandoffsAtom),
      [threadKey]: persisted,
    });
  }
  return persisted;
}

export function armFreshSession(
  threadKey: string,
  options?: { readonly includeSavedHandoff?: boolean },
): void {
  appAtomRegistry.set(freshSessionArmsAtom, {
    ...appAtomRegistry.get(freshSessionArmsAtom),
    [threadKey]: {
      armedAt: Date.now(),
      includeSavedHandoff: options?.includeSavedHandoff === true,
    },
  });
}

/** With `arm`, clears only that arm, so a send never consumes one made while it was in flight. */
export function disarmFreshSession(threadKey: string, arm?: number): void {
  const current = appAtomRegistry.get(freshSessionArmsAtom);
  const existing = current[threadKey];
  if (existing === undefined || (arm !== undefined && existing.armedAt !== arm)) return;
  const { [threadKey]: _removed, ...rest } = current;
  appAtomRegistry.set(freshSessionArmsAtom, rest);
}

export function readFreshSessionArm(threadKey: string): number | undefined {
  return appAtomRegistry.get(freshSessionArmsAtom)[threadKey]?.armedAt;
}

export function readFreshSessionHandoff(threadKey: string): SavedThreadHandoff | null {
  const arm = appAtomRegistry.get(freshSessionArmsAtom)[threadKey];
  if (!arm?.includeSavedHandoff) return null;
  return readThreadHandoff(threadKey);
}

export function useFreshSessionArmed(threadKey: string): boolean {
  return useAtomValue(freshSessionArmsAtom)[threadKey] !== undefined;
}

export function useFreshSessionHandoff(threadKey: string): SavedThreadHandoff | null {
  const arm = useAtomValue(freshSessionArmsAtom)[threadKey];
  const saved = useAtomValue(savedHandoffsAtom)[threadKey];
  if (!arm?.includeSavedHandoff) return null;
  return saved ?? readPersistedHandoff(threadKey);
}
