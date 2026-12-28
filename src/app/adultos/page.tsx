import Link from "next/link";
import { AgeGate } from "@/components/adult/age-gate";
import { AdultSoon } from "@/components/adult/soon";
import { AdultBrowse } from "@/components/adult/browse";
import { AdultPage } from "@/components/adult/listing";
import { adultList, adultQuery } from "@/lib/adult/catalog";
import { ADULT_CATEGORIES } from "@/lib/adult/demo";
import { hasAdultAccess, isAdultSectionOpen } from "@/lib/adult/gate";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function Page({ searchParams }: Props) {
  if (!(await isAdultSectionOpen())) return <AdultSoon />;
  if (!(await hasAdultAccess())) return <AgeGate path="/adultos" />;
  const visible = await adultList();
  return (
    <AdultPage
      title="Grupos e canais para adultos"
      intro="Área separada do catálogo geral, restrita a maiores de 18 anos."
    >
      <ul className="grid grid-cols-2 gap-3 lg:grid-cols-3">
        {ADULT_CATEGORIES.map((category) => (
          <li
            key={category.slug}
            className="border-line hover:border-brand-500 relative rounded-2xl border p-4"
          >
            <Link
              href={`/adultos/categoria/${category.slug}`}
              prefetch={false}
              className="text-ink font-semibold after:absolute after:inset-0"
            >
              {category.name}
            </Link>
            <p className="text-muted text-sm">
              {category.closed
                ? "Fechada"
                : `${visible.filter((c) => c.category === category.slug).length} registros`}
              {!category.closed && (
                <span className="hidden sm:inline"> · {category.description}</span>
              )}
            </p>
          </li>
        ))}
      </ul>
      <AdultBrowse path="/adultos" query={adultQuery(await searchParams)} />
    </AdultPage>
  );
}
