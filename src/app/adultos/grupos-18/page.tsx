import type { Metadata } from "next";
import { AgeGate } from "@/components/adult/age-gate";
import { AdultBrowse } from "@/components/adult/browse";
import { AdultPage } from "@/components/adult/listing";
import { adultQuery } from "@/lib/adult/catalog";
import { hasAdultAccess } from "@/lib/adult/gate";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const title = "Grupos de Telegram +18";
const intro =
  "Grupos do Telegram para maiores de 18 anos, organizados por categoria. Cada um passa por revisão individual antes de entrar e pode ser denunciado a qualquer momento.";

export const metadata: Metadata = { title, description: intro };

export default async function Page({ searchParams }: Props) {
  if (!(await hasAdultAccess())) {
    return <AgeGate path="/adultos/grupos-18" title={title} intro={intro} />;
  }
  return (
    <AdultPage title={title} intro={intro}>
      <AdultBrowse
        path="/adultos/grupos-18"
        query={adultQuery(await searchParams)}
        fixed={{ type: "group" }}
      />
    </AdultPage>
  );
}
