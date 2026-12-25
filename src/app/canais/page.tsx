import { listingMetadata, ListingView, TYPE_LISTINGS } from "@/components/listing";

export const generateMetadata = () => listingMetadata(TYPE_LISTINGS.channel);

export default function Page() {
  return <ListingView listing={TYPE_LISTINGS.channel} page={1} />;
}
