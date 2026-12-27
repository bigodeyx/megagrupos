import Link from "next/link";
import { AgeGate } from "@/components/adult/age-gate";
import { AdultGrid, AdultPage } from "@/components/adult/listing";
import { adultList } from "@/lib/adult/catalog";
import { ADULT_CATEGORIES } from "@/lib/adult/demo";
import { hasAdultAccess } from "@/lib/adult/gate";

export default async function Page() {
  if (!(await hasAdultAccess())) return <AgeGate path="/adultos" />;
  return (
    <AdultPage
      title="Grupos e canais para adultos"
      intro="Área separada do catálogo geral, restrita a maiores de 18 anos."
    >
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {ADULT_CATEGORIES.map((category) => (
          <li key={category.slug} className="border-line rounded-2xl border p-4">
            <Link
              href={`/adultos/categoria/${category.slug}`}
              prefetch={false}
              className="text-ink font-semibold hover:underline"
            >
              {category.name}
            </Link>
            <p className="text-muted text-sm">
              {category.closed ? "Fechada" : category.description}
            </p>
          </li>
        ))}
      </ul>
      <AdultGrid items={adultList()} />
    </AdultPage>
  );
}
