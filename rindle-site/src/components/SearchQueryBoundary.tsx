import type { ReactNode } from "react";

// Pass-through boundary preserved for search routes/overlays.
export function SearchQueryBoundary({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
