/** Advance one discovered rollout. Reports only work counters, while the
 * staging port owns durable cursor and response writes.
 */
export async function syncSshCodexRollout({
  hostKey, sourceKey, reader, staging, maximumPages = 4, signal,
}) {
  if (!Number.isSafeInteger(maximumPages) || maximumPages < 1 || maximumPages > 16) {
    throw new TypeError("Invalid SSH rollout page budget");
  }
  const result = { status: "page_budget", bytesRead: 0, verificationBytes: 0, inserted: 0 };
  for (let i = 0; i < maximumPages; i++) {
    signal?.throwIfAborted();
    const current = staging.checkpoint(hostKey, sourceKey);
    const page = await reader.read({ key: sourceKey, ...(current ?? {}), signal });
    signal?.throwIfAborted();
    if (page.status !== "page") return { ...result, status: page.status };
    result.bytesRead += page.bytesRead;
    result.verificationBytes += page.verificationBytes;
    const accepted = staging.commit(hostKey, sourceKey, current?.revision ?? 0, page);
    if (accepted.status !== "committed") return { ...result, status: accepted.status };
    result.inserted += accepted.inserted;
    if (page.deferred || page.offset === page.stat.size) return { ...result, status: page.deferred ? "deferred_tail" : "complete" };
  }
  return result;
}
