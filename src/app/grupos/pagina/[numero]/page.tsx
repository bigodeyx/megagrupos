import { listingMetadata, ListingView, pageParams, TYPE_LISTINGS } from "@/components/listing";

type Props = { params: Promise<{ numero: string }> };

export const dynamicParams = false;
export const generateStaticParams = () => pageParams(TYPE_LISTINGS.group.filter);

export async function generateMetadata({ params }: Props) {
  return listingMetadata(TYPE_LISTINGS.group, Number((await params).numero));
}

export default async function Page({ params }: Props) {
  return <ListingView listing={TYPE_LISTINGS.group} page={Number((await params).numero)} />;
}
