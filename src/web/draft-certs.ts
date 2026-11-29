// rc.20: the takeover draft page keeps its certificate choices and the certificates read on the hosts by item id; an item
// renamed (Save beside its id) keeps both under its new id, and confirming sends only the draft's items.

/** The record with the value under `from` moved to `to` (a value already under `to` is replaced); the same record when nothing moves. */
export function moveKey<T>(record: Record<string, T>, from: string, to: string): Record<string, T> {
  if (from === to || !(from in record)) return record;
  const { [from]: value, ...rest } = record;
  return { ...rest, [to]: value as T };
}

export type CertConfirm = { host: true } | { cert: string; version: number };

/** The confirm request's certs: the choice ("host" or "cert#version") of every item of the draft, by its current id. */
export function certsForConfirm(chosen: Record<string, string>, items: string[]): Record<string, CertConfirm> {
  return Object.fromEntries(items.filter((item) => chosen[item]).map((item) => {
    const ref = chosen[item]!;
    if (ref === "host") return [item, { host: true as const }];
    const at = ref.lastIndexOf("#");
    return [item, { cert: ref.slice(0, at), version: Number(ref.slice(at + 1)) }];
  }));
}
