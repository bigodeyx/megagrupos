import { AdultRecord } from "@/components/adult/record";

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  return <AdultRecord type="group" slug={(await params).slug} />;
}
