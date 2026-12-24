import { createThreadHandoffStore } from "@t3tools/client-runtime/thread-handoff-store";

import { writeFileAtomically } from "../lib/atomic-file";

async function handoffsFile() {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, "thread-handoffs.json");
}

export const threadHandoffs = createThreadHandoffStore({
  read: async () => {
    const file = await handoffsFile();
    return file.exists ? file.text() : undefined;
  },
  write: async (contents) => writeFileAtomically(await handoffsFile(), contents),
});
