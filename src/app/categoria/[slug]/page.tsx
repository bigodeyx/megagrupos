import { notFound } from "next/navigation";
import { categoryListing, listingMetadata, ListingView } from "@/components/listing";
import { getCatalog } from "@/lib/catalog";

type Props = { params: Promise<{ slug: string }> };

export const dynamicParams = false;
export async function generateStaticParams() {
  return (await getCatalog().categories()).map((c) => ({ slug: c.slug }));
}

export async function generateMetadata({ params }: Props) {
  const listing = await categoryListing((await params).slug);
  return listing ? listingMetadata(listing) : {};
}

export default async function Page({ params }: Props) {
  const listing = await categoryListing((await params).slug);
  if (!listing) notFound();
  return <ListingView listing={listing} page={1} />;
}
