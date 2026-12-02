import { startModelProxy } from "./model_proxy.mjs";
import { fetchModelEntry } from "./validate.mjs";

export async function fetchModelEntryThroughProxy({ upstream, caFile, apiKey, model }) {
  const probe = await startModelProxy({ upstream, caFile, authToken: apiKey ?? undefined });
  try {
    return await fetchModelEntry(probe.url, model);
  } finally {
    await probe.close();
  }
}
