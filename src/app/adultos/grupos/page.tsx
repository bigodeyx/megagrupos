import { AgeGate } from "@/components/adult/age-gate";
import { AdultBrowse } from "@/components/adult/browse";
import { AdultPage } from "@/components/adult/listing";
import { adultQuery } from "@/lib/adult/catalog";
import { hasAdultAccess } from "@/lib/adult/gate";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function Page({ searchParams }: Props) {
  if (!(await hasAdultAccess())) return <AgeGate path="/adultos/grupos" />;
  return (
    <AdultPage title="Grupos para adultos">
      <AdultBrowse
        path="/adultos/grupos"
        query={adultQuery(await searchParams)}
        fixed={{ type: "group" }}
      />
    </AdultPage>
  );
}
