import { AgeGate } from "@/components/adult/age-gate";
import { AdultBrowse } from "@/components/adult/browse";
import { AdultPage } from "@/components/adult/listing";
import { adultQuery } from "@/lib/adult/catalog";
import { hasAdultAccess } from "@/lib/adult/gate";

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!(await hasAdultAccess())) return <AgeGate path="/adultos/busca" />;
  const query = adultQuery(await searchParams);
  return (
    <AdultPage title="Buscar na área adulta">
      <form method="get" role="search" className="flex max-w-xl gap-2">
        <label htmlFor="q" className="sr-only">
          Assunto ou nome
        </label>
        <input
          id="q"
          name="q"
          type="search"
          defaultValue={query.q}
          maxLength={80}
          required
          className="border-line min-w-0 flex-1 rounded-xl border px-4 py-2.5"
        />
        <button type="submit" className="bg-brand-600 rounded-xl px-5 font-semibold text-white">
          Buscar
        </button>
      </form>
      {query.q && <AdultBrowse path="/adultos/busca" query={query} />}
    </AdultPage>
  );
}
