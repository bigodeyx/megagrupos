import { MailLink } from "@/components/mail-link";
import { TextPage } from "@/components/text-page";
import { getCatalog } from "@/lib/catalog";
import { pageMetadata } from "@/lib/seo";
import { readSubmissionConfig } from "@/lib/submissions/config";
import { SubmissionForm } from "./form";

export const metadata = pageMetadata({
  title: "Adicionar grupo ou canal",
  description: "Como sugerir um grupo ou canal público do Telegram para o catálogo do MegaGrupos.",
  path: "/adicionar",
});

export default async function Page() {
  const config = readSubmissionConfig();
  const categories = config
    ? (await getCatalog().categories()).map(({ slug, name }) => ({ slug, name }))
    : [];
  return (
    <TextPage title="Adicionar grupo ou canal" path="/adicionar">
      {config ? (
        <>
          <p>
            Toda sugestão passa por revisão antes de aparecer no site. Se você informar um e-mail,
            ele é usado só para falar sobre este envio e não é publicado.
          </p>
          <SubmissionForm siteKey={config.siteKey} categories={categories} />
        </>
      ) : (
        <>
          <p>
            Envie um e-mail para <MailLink subject="Sugestão de grupo ou canal" /> com:
          </p>
          <ul>
            <li>o link público (t.me/nome);</li>
            <li>se é grupo ou canal;</li>
            <li>a categoria;</li>
            <li>uma descrição curta, escrita por você.</li>
          </ul>
        </>
      )}
      <h2>Critérios</h2>
      <p>
        Aceitamos apenas links públicos por nome de usuário. Convites privados, conteúdo adulto,
        ilegal ou fraudulento não são publicados. O envio não garante a inclusão.
      </p>
    </TextPage>
  );
}
