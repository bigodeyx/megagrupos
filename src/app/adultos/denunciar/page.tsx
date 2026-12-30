import Link from "next/link";
import { AdultPage } from "@/components/adult/listing";
import { MailLink } from "@/components/mail-link";
import { adultList, adultRecordExists } from "@/lib/adult/catalog";
import { requireAdultSection } from "@/lib/adult/gate";
import { MAX_DETAILS, REPORT_REASONS } from "@/lib/adult/reports";
import { sendReport } from "../actions";

type Query = Record<"ficha" | "erro" | "protocolo" | "suspensa", string | string[] | undefined>;

const one = (value: string | string[] | undefined) =>
  typeof value === "string" ? value.slice(0, 200) : "";

// Open without the age gate: a person asking for removal must not have to browse the section.
// For the same reason the list shows codes, never names or descriptions.
export default async function Page({ searchParams }: { searchParams: Promise<Query> }) {
  await requireAdultSection();
  const query = await searchParams;
  const chosen = adultRecordExists(one(query.ficha)) ? one(query.ficha) : "";
  const visible = (await adultList()).map((c) => c.slug);
  const codes = [...new Set([...visible, ...(chosen ? [chosen] : [])])];
  const protocol = one(query.protocolo);
  const field = "border-line w-full rounded-xl border px-4 py-2.5";
  return (
    <AdultPage
      title="Denunciar ou pedir remoção"
      intro="Não envie imagens nem copie o material denunciado. Basta indicar a ficha e o motivo."
    >
      {protocol && (
        <p role="status" className="bg-surface max-w-xl rounded-2xl p-4 font-semibold">
          Recebido. Protocolo {protocol}.
          {one(query.suspensa) && " A ficha foi suspensa até a análise."}
        </p>
      )}
      {one(query.erro) && (
        <p role="alert" className="max-w-xl rounded-2xl bg-red-50 p-4 font-semibold text-red-900">
          {one(query.erro)}
        </p>
      )}
      <form action={sendReport} className="max-w-xl space-y-4">
        <label className="block space-y-1">
          <span className="font-semibold">Ficha</span>
          <select name="slug" defaultValue={chosen} required className={field}>
            <option value="">Escolha</option>
            {codes.map((code) => (
              <option key={code} value={code}>
                {code}
              </option>
            ))}
          </select>
        </label>
        <label className="block space-y-1">
          <span className="font-semibold">Motivo</span>
          <select name="reason" required className={field}>
            <option value="">Escolha</option>
            {Object.entries(REPORT_REASONS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="block space-y-1">
          <span className="font-semibold">Detalhes (opcional)</span>
          <textarea name="details" rows={4} maxLength={MAX_DETAILS} className={field} />
        </label>
        <label className="block space-y-1">
          <span className="font-semibold">Seu e-mail (opcional)</span>
          <input name="contact" type="email" maxLength={254} className={field} />
        </label>
        <p className="text-muted text-sm">
          O que guardamos está nas{" "}
          <Link href="/adultos/regras" prefetch={false} className="underline">
            regras e privacidade
          </Link>
          .
        </p>
        <button
          type="submit"
          className="bg-brand-600 rounded-xl px-6 py-3 font-semibold text-white"
        >
          Enviar denúncia
        </button>
      </form>
      <p className="text-muted text-sm">
        Também é possível escrever para <MailLink subject="Denúncia: área adulta" />.
      </p>
    </AdultPage>
  );
}
