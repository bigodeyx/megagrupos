import Link from "next/link";
import { Avatar, TypeBadge } from "@/components/community-card";
import { Container, PageHeader } from "@/components/page-header";
import type { AdultCommunity } from "@/lib/adult/demo";

export const adultPath = (c: Pick<AdultCommunity, "type" | "slug">) =>
  `/adultos/${c.type === "group" ? "grupo" : "canal"}/${c.slug}`;

export function AdultGrid({ items }: { items: AdultCommunity[] }) {
  if (items.length === 0) {
    return <p className="text-muted">Nenhum registro nesta lista.</p>;
  }
  return (
    <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {items.map((item) => (
        <li
          key={item.slug}
          className="border-line shadow-card relative flex flex-col gap-3 rounded-2xl border bg-white p-5"
        >
          <div className="flex items-center gap-3">
            <Avatar title={item.title} />
            <div className="min-w-0 space-y-1">
              <h2 className="text-ink leading-snug font-semibold break-words">
                <Link
                  href={adultPath(item)}
                  prefetch={false}
                  className="after:absolute after:inset-0"
                >
                  {item.title}
                </Link>
              </h2>
              <TypeBadge type={item.type} />
            </div>
          </div>
          <p className="text-muted line-clamp-3 text-sm">{item.description}</p>
        </li>
      ))}
    </ul>
  );
}

export function AdultPage({
  title,
  intro,
  children,
}: {
  title: string;
  intro?: string;
  children: React.ReactNode;
}) {
  return (
    <>
      <PageHeader>
        <h1 className="text-ink text-3xl font-extrabold tracking-tight sm:text-4xl">{title}</h1>
        {intro && <p className="text-muted max-w-2xl">{intro}</p>}
      </PageHeader>
      <Container>{children}</Container>
    </>
  );
}
