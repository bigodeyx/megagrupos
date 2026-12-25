import type { ReactNode } from "react";

/** The band at the top of every inner page. */
export function PageHeader({ children }: { children: ReactNode }) {
  return (
    <div className="bg-aurora border-line border-b">
      <div className="mx-auto max-w-6xl space-y-4 px-4 py-8 sm:px-6 sm:py-10">{children}</div>
    </div>
  );
}

export function Container({ children }: { children: ReactNode }) {
  return <div className="mx-auto max-w-6xl space-y-8 px-4 py-8 sm:px-6 sm:py-10">{children}</div>;
}
