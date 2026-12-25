import { notFound } from "next/navigation";
import { categoryListing, listingMetadata, ListingView, pageParams } from "@/components/listing";
import { getCatalog } from "@/lib/catalog";

type Props = { params: Promise<{ slug: string; numero: string }> };

export const dynamicParams = false;
export async function generateStaticParams() {
  const all = await Promise.all(
    (await getCatalog().categories()).map(async (c) =>
      (await pageParams({ category: c.slug })).map((p) => ({ slug: c.slug, ...p })),
    ),
  );
  return all.flat();
}

export async function generateMetadata({ params }: Props) {
  const { slug, numero } = await params;
  const listing = await categoryListing(slug);
  return listing ? listingMetadata(listing, Number(numero)) : {};
}

export default async function Page({ params }: Props) {
  const { slug, numero } = await params;
  const listing = await categoryListing(slug);
  if (!listing) notFound();
  return <ListingView listing={listing} page={Number(numero)} />;
}
