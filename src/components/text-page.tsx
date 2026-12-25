import type { ReactNode } from "react";
import { Breadcrumbs } from "./breadcrumbs";

export function TextPage({
  title,
  path,
  children,
}: {
  title: string;
  path: string;
  children: ReactNode;
}) {
  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <Breadcrumbs trail={[{ name: title, path }]} />
      <h1 className="text-3xl font-bold tracking-tight">{title}</h1>
      <div className="space-y-4 [&_a]:underline [&_h2]:pt-3 [&_h2]:text-xl [&_h2]:font-bold [&_ul]:list-disc [&_ul]:pl-6">
        {children}
      </div>
    </div>
  );
}
