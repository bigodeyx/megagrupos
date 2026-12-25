import { listingMetadata, ListingView, TYPE_LISTINGS } from "@/components/listing";

export const generateMetadata = () => listingMetadata(TYPE_LISTINGS.group);

export default function Page() {
  return <ListingView listing={TYPE_LISTINGS.group} page={1} />;
}
