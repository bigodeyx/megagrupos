import { MailLink } from "@/components/mail-link";
import { TextPage } from "@/components/text-page";
import { pageMetadata } from "@/lib/seo";
import { siteConfig } from "@/lib/site";

export const metadata = pageMetadata({
  title: "Política de privacidade",
  description:
    "Quais dados o MegaGrupos trata, para quê, com quem são compartilhados e como exercer os seus direitos pela LGPD.",
  path: "/politica-de-privacidade",
});

export default function Page() {
  return (
    <TextPage title="Política de privacidade" path="/politica-de-privacidade">
      <p>Última atualização: 27 de dezembro de 2026.</p>
      <h2>Quem trata os dados</h2>
      <p>
        {siteConfig.operatorName
          ? `O controlador é ${siteConfig.operatorName}. `
          : "O responsável pelo MegaGrupos é o controlador dos dados. "}
        O contato para assuntos de privacidade é <MailLink subject="Privacidade" />.
      </p>
      <h2>Navegação</h2>
      <p>
        O site não tem cadastro, não usa cookies próprios e não usa ferramentas de análise ou
        publicidade.
      </p>
      <h2>Registros técnicos</h2>
      <p>
        O provedor de hospedagem pode registrar endereço IP, data, hora, página acessada (inclusive
        o termo digitado na busca, que aparece no endereço) e navegador, para segurança e
        funcionamento do site, com base no legítimo interesse. O prazo de guarda é o do provedor.
      </p>
      <h2>E-mails</h2>
      <p>
        Sugestões, denúncias e pedidos chegam por e-mail. Usamos o seu endereço e a mensagem para
        responder e tratar o pedido, e apagamos quando não forem mais necessários, salvo dever legal
        ou defesa de direitos. Não envie documentos ou imagens íntimas.
      </p>
      <h2>Dados publicados sobre comunidades</h2>
      <p>
        Publicamos nome, nome de usuário e uma descrição de grupos e canais que já são públicos no
        Telegram. Quando isso identificar uma pessoa, ela pode pedir correção ou remoção.
      </p>
      <h2>Compartilhamento</h2>
      <p>
        Os dados passam pelos provedores de hospedagem e de e-mail, que podem processá-los fora do
        Brasil. Não vendemos dados. Podemos entregá-los a autoridades quando a lei exigir.
      </p>
      <h2>Links externos</h2>
      <p>Ao abrir um link para o Telegram, valem as regras de privacidade do Telegram.</p>
      <h2>Seus direitos</h2>
      <p>
        Pela Lei Geral de Proteção de Dados (Lei 13.709/2018), você pode pedir confirmação, acesso,
        correção, anonimização ou exclusão dos seus dados, informação sobre compartilhamento e se
        opor a um tratamento. Também pode reclamar à Autoridade Nacional de Proteção de Dados
        (ANPD).
      </p>
    </TextPage>
  );
}
