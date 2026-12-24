import { createThreadHandoffStore } from "@t3tools/client-runtime/thread-handoff-store";

import { t3Platform } from "../platform/native.ts";

const HANDOFFS_FILE = "thread-handoffs.json";

export const threadHandoffs = createThreadHandoffStore({
  read: () => t3Platform().readCacheFile(HANDOFFS_FILE),
  write: (contents) => t3Platform().writeCacheFile(HANDOFFS_FILE, contents),
});
