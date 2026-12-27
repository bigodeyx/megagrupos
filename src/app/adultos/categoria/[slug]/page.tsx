import { notFound } from "next/navigation";
import { AgeGate } from "@/components/adult/age-gate";
import { AdultBrowse } from "@/components/adult/browse";
import { AdultPage } from "@/components/adult/listing";
import { adultCategory, adultQuery } from "@/lib/adult/catalog";
import { hasAdultAccess } from "@/lib/adult/gate";

type Props = {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function Page({ params, searchParams }: Props) {
  const { slug } = await params;
  const allowed = await hasAdultAccess();
  const category = adultCategory(slug);
  if (!category) notFound();
  if (!allowed) return <AgeGate path={`/adultos/categoria/${category.slug}`} />;
  return (
    <AdultPage title={category.name} intro={category.description}>
      {category.closed ? (
        <p className="border-line rounded-2xl border border-dashed p-6 font-semibold">
          {category.closed}
        </p>
      ) : (
        <AdultBrowse
          path={`/adultos/categoria/${category.slug}`}
          query={adultQuery(await searchParams)}
          fixed={{ category: category.slug }}
        />
      )}
    </AdultPage>
  );
}
