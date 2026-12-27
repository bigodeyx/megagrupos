import { AgeGate } from "@/components/adult/age-gate";
import { AdultBrowse } from "@/components/adult/browse";
import { AdultPage } from "@/components/adult/listing";
import { adultQuery } from "@/lib/adult/catalog";
import { hasAdultAccess } from "@/lib/adult/gate";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function Page({ searchParams }: Props) {
  if (!(await hasAdultAccess())) return <AgeGate path="/adultos/canais" />;
  return (
    <AdultPage title="Canais para adultos">
      <AdultBrowse
        path="/adultos/canais"
        query={adultQuery(await searchParams)}
        fixed={{ type: "channel" }}
      />
    </AdultPage>
  );
}
