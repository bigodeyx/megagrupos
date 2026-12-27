import { MailLink } from "@/components/mail-link";
import { TextPage } from "@/components/text-page";
import { pageMetadata } from "@/lib/seo";

export const metadata = pageMetadata({
  title: "Sobre o MegaGrupos",
  description:
    "Como o catálogo do MegaGrupos é montado: origem das comunidades, triagem, limites da moderação e como pedir correção ou remoção.",
  path: "/sobre",
});

export default function Page() {
  return (
    <TextPage title="Sobre o MegaGrupos" path="/sobre">
      <p>
        O MegaGrupos é um diretório independente de grupos e canais públicos do Telegram, em
        português. Ele existe para ajudar você a encontrar comunidades por assunto.
      </p>
      <h2>De onde vêm as comunidades</h2>
      <p>
        Em dezembro de 2026, o catálogo recebeu uma importação em lote de links públicos reunidos em
        outro diretório do mesmo responsável. Sugestões novas chegam por e-mail.
      </p>
      <h2>Triagem</h2>
      <p>
        Antes de entrar, o link é conferido e o nome e a descrição pública passam por um filtro.
        Parte das entradas fica retida ou é recusada. Depois, olhamos as publicações recentes quando
        o Telegram as mostra publicamente. As descrições são escritas para o MegaGrupos com apoio de
        ferramentas automatizadas.
      </p>
      <h2>Limites</h2>
      <p>
        Não acompanhamos tudo o que cada grupo ou canal publica, e não é possível conferir as
        conversas dos grupos. O conteúdo, o nome e o link podem mudar depois da inclusão. Estar na
        lista não é recomendação nem garantia. Muitos canais de ofertas ganham comissão pelos links
        que divulgam.
      </p>
      <h2>O que não publicamos</h2>
      <p>
        Não publicamos conteúdo adulto, ilegal, fraudulento, íntimo sem consentimento ou que coloque
        menores em risco.
      </p>
      <h2>Correção e remoção</h2>
      <p>
        Cada ficha tem o link <strong>Denunciar ou pedir remoção</strong>. Você também pode escrever
        para <MailLink subject="Pedido de remoção" />. Uma comunidade pode ser suspensa enquanto é
        analisada.
      </p>
      <p>O MegaGrupos não tem vínculo com o Telegram.</p>
    </TextPage>
  );
}
