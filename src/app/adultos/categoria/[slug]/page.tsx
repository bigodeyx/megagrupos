import { notFound } from "next/navigation";
import { AgeGate } from "@/components/adult/age-gate";
import { AdultGrid, AdultPage } from "@/components/adult/listing";
import { adultCategory, adultList } from "@/lib/adult/catalog";
import { hasAdultAccess } from "@/lib/adult/gate";

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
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
        <AdultGrid items={adultList({ category: category.slug })} />
      )}
    </AdultPage>
  );
}
