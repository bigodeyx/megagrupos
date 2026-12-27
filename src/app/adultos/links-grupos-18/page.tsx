import type { Metadata } from "next";
import { AgeGate } from "@/components/adult/age-gate";
import { AdultBrowse } from "@/components/adult/browse";
import { AdultPage } from "@/components/adult/listing";
import { adultQuery } from "@/lib/adult/catalog";
import { hasAdultAccess } from "@/lib/adult/gate";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const title = "Links de grupos +18 do Telegram";
const intro =
  "Links de grupos e canais adultos do Telegram para maiores de 18 anos. Antes de entrar em uma comunidade, leia as regras; link quebrado ou conteúdo irregular pode ser denunciado.";

export const metadata: Metadata = { title, description: intro };

export default async function Page({ searchParams }: Props) {
  if (!(await hasAdultAccess())) {
    return <AgeGate path="/adultos/links-grupos-18" title={title} intro={intro} />;
  }
  return (
    <AdultPage title={title} intro={intro}>
      <AdultBrowse path="/adultos/links-grupos-18" query={adultQuery(await searchParams)} />
    </AdultPage>
  );
}
