import {
  buildCompactThreadHandoffBrief,
  type CompactThreadHandoffInput,
} from "@t3tools/shared/compactHandoff";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export interface SavedThreadHandoff {
  readonly markdown: string;
  readonly estimatedTokens: number;
  readonly savedAt: number;
}

const MAX_SAVED_HANDOFFS = 50;

const SavedThreadHandoffsJson = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.Struct({
      markdown: Schema.String,
      estimatedTokens: Schema.Number,
      savedAt: Schema.Number,
    }),
  ),
);
const decodeSavedHandoffs = Schema.decodeUnknownOption(SavedThreadHandoffsJson);
const encodeSavedHandoffs = Schema.encodeSync(SavedThreadHandoffsJson);

/**
 * The mobile clients' saved briefs, kept in one file so `/handoff resume` works after a restart.
 * Attaching a brief to the next fresh message is not saved: a pending `/clear` ends with the app.
 */
export function createThreadHandoffStore(file: {
  readonly read: () => Promise<string | undefined>;
  readonly write: (contents: string) => Promise<void>;
}) {
  let saved: Readonly<Record<string, SavedThreadHandoff>> = {};
  const attached = new Set<string>();
  let loading: Promise<void> | undefined;
  let writes: Promise<void> = Promise.resolve();

  const load = (): Promise<void> => {
    loading ??= file
      .read()
      .catch(() => undefined)
      .then((raw) => {
        const stored =
          raw === undefined ? {} : Option.getOrElse(decodeSavedHandoffs(raw), () => ({}));
        // Briefs saved before the file was read are newer than what it holds.
        saved = { ...stored, ...saved };
      });
    return loading;
  };

  const read = (threadKey: string): SavedThreadHandoff | null => saved[threadKey] ?? null;

  const setAttached = (threadKey: string, attach: boolean): void => {
    if (attach) attached.add(threadKey);
    else attached.delete(threadKey);
  };

  return {
    load,
    read,
    setAttached,
    /** The brief the next fresh message carries, when `/handoff new` armed one. */
    readAttached: (threadKey: string): SavedThreadHandoff | null =>
      attached.has(threadKey) ? read(threadKey) : null,
    /** Saves a new brief, or keeps the saved one when the thread has no messages loaded. */
    save: (
      threadKey: string,
      input: CompactThreadHandoffInput,
      now: number,
    ): SavedThreadHandoff => {
      const built = buildCompactThreadHandoffBrief(input);
      const existing = read(threadKey);
      if (built.messageCount === 0 && existing !== null) return existing;
      const entry = {
        markdown: built.markdown,
        estimatedTokens: built.estimatedTokens,
        savedAt: now,
      };
      saved = { ...saved, [threadKey]: entry };
      writes = writes
        .then(load)
        .then(() => {
          saved = Object.fromEntries(
            Object.entries(saved)
              .sort(([, left], [, right]) => right.savedAt - left.savedAt)
              .slice(0, MAX_SAVED_HANDOFFS),
          );
          return file.write(encodeSavedHandoffs(saved));
        })
        // The brief stays in memory; the next save writes again.
        .catch(() => undefined);
      return entry;
    },
    flush: (): Promise<void> => writes,
  };
}
