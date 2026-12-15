// On-disk sqlite-mvcc format version and R2 / local object-store key prefix.
//
// Format v6 (`COW_FORMAT_VERSION = 6` in lang-maker main) adds `CowCatalogIndex.flags` and
// inline delta kind 4, and strictly rejects Format v5 headers. Storing Format v6 objects under
// `v6/` (`v6/meta/head`, `v6/seg/<hex>.cow`) inside the existing R2 buckets enables zero-downtime
// upload alongside live v5 data, atomic deploy cutover, and instant rollback to v5 if needed.

export const MVCC_FORMAT_VERSION = 6;
export const MVCC_STORAGE_PREFIX = "v6/";

export function normalizeStoragePrefix(prefix: string): string {
  const trimmed = prefix.replace(/^\/+|\/+$/g, "");
  return trimmed ? `${trimmed}/` : "";
}

export function prefixObjectKey(prefix: string, relKey: string): string {
  const cleanPrefix = normalizeStoragePrefix(prefix);
  const cleanRel = relKey.replace(/^\/+/, "");
  return `${cleanPrefix}${cleanRel}`;
}
