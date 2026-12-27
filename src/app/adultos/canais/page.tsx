import { AgeGate } from "@/components/adult/age-gate";
import { AdultGrid, AdultPage } from "@/components/adult/listing";
import { adultList } from "@/lib/adult/catalog";
import { hasAdultAccess } from "@/lib/adult/gate";

export default async function Page() {
  if (!(await hasAdultAccess())) return <AgeGate path="/adultos/canais" />;
  return (
    <AdultPage title="Canais para adultos">
      <AdultGrid items={adultList({ type: "channel" })} />
    </AdultPage>
  );
}
