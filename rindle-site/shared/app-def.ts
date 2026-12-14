// Shared domain types and mutation schemas (zero Rindle runtime dependencies).
// Re-exports `shared/db-types.ts` and `shared/mutation-schemas.ts` so existing imports
// of `Post`, `Thought`, `Paste`, `PasteLanguage`, `PasteAttachment`, `CreateThoughtArgs`, etc.
// stay clean and acyclic.

export * from "./db-types.ts";
export * from "./mutation-schemas.ts";
