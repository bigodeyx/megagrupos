import type { ReactNode } from "react";
import { Breadcrumbs } from "./breadcrumbs";
import { PageHeader } from "./page-header";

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
    <>
      <PageHeader>
        <Breadcrumbs trail={[{ name: title, path }]} />
        <h1 className="text-ink text-3xl font-extrabold tracking-tight sm:text-4xl">{title}</h1>
      </PageHeader>
      <div className="text-ink/90 [&_a]:text-brand-700 [&_h2]:text-ink mx-auto max-w-2xl space-y-4 px-4 py-10 text-[1.0625rem] leading-relaxed sm:px-6 [&_a]:font-medium [&_a]:underline [&_h2]:pt-4 [&_h2]:text-xl [&_h2]:font-bold [&_ul]:list-disc [&_ul]:space-y-1 [&_ul]:pl-6">
        {children}
      </div>
    </>
  );
}
