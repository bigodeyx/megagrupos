import { AdultPage } from "@/components/adult/listing";
import Link from "next/link";
import { MailLink } from "@/components/mail-link";
import { ageProvider } from "@/lib/adult/age";
import { requireAdultSection } from "@/lib/adult/gate";

export default async function Page() {
  await requireAdultSection();
  const { id, ttlSeconds } = ageProvider();
  const hours = ttlSeconds / 3600;
  return (
    <AdultPage
      title="Regras e remoção"
      intro="Como a área funciona, o que é guardado e como pedir remoção."
    >
      <div className="max-w-2xl space-y-4 [&_a]:underline [&_h2]:text-xl [&_h2]:font-bold [&_ul]:list-disc [&_ul]:pl-6">
        <h2>Nunca publicado</h2>
        <ul>
          <li>qualquer indício de menor de idade;</li>
          <li>imagem íntima sem consentimento, material vazado ou de pessoas famosas;</li>
          <li>exploração, coação, violência ou qualquer atividade ilegal.</li>
        </ul>
        <h2>Entrada</h2>
        <p>
          Cada comunidade passa por aprovação individual, com conferência do nome, da descrição e
          das publicações. Não há importação automática.
        </p>
        <h2>Denúncias</h2>
        <p>
          Denúncias de menor, imagem sem consentimento ou exploração suspendem a ficha na hora, até
          a decisão de uma pessoa. As demais são analisadas em seguida.
        </p>
        <h2>Pedido de remoção</h2>
        <p>
          A vítima, o responsável legal ou qualquer pessoa afetada pode pedir a retirada, sem ordem
          judicial, pela <Link href="/adultos/denunciar">página de denúncia</Link> ou por{" "}
          <MailLink subject="Remoção: área adulta" />. Não é preciso entrar na área nem verificar a
          idade para isso.
        </p>
        <p>
          Indícios de abuso ou exploração de criança ou adolescente são retirados e comunicados às
          autoridades, com a guarda dos registros que a lei exigir.
        </p>
        <h2>Privacidade</h2>
        <ul>
          <li>
            {id === "didit"
              ? "A idade é verificada pela Didit, fora deste site e do Brasil (por padrão na União Europeia), com documento ou imagem. Lemos só o resultado e pedimos a exclusão da sessão."
              : "Neste ambiente a idade é apenas declarada: nenhuma verificação é feita."}
          </li>
          <li>
            Um cookie guarda, por {hours === 1 ? "uma hora" : `${hours} horas`}, que o acesso foi
            liberado. Ele não identifica você.
          </li>
          <li>
            Da denúncia guardamos o motivo, o texto e o contato, se informado, enquanto forem
            necessários para tratar o pedido, cumprir a lei e defender direitos. Para evitar abuso,
            um código derivado do endereço de rede é apagado após 24 horas.
          </li>
          <li>
            O banco das denúncias fica no Brasil (Supabase). Um aviso com o protocolo e o código da
            ficha, sem o texto, é enviado pelo Telegram.
          </li>
          <li>
            Pela LGPD, você pode pedir acesso, correção ou exclusão dos seus dados e reclamar à
            ANPD. Veja também a <Link href="/politica-de-privacidade">política de privacidade</Link>
            .
          </li>
        </ul>
      </div>
    </AdultPage>
  );
}
