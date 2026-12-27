import { MailLink } from "@/components/mail-link";
import { TextPage } from "@/components/text-page";
import { pageMetadata } from "@/lib/seo";
import { siteConfig } from "@/lib/site";

export const metadata = pageMetadata({
  title: "Termos de uso",
  description:
    "Regras de uso do MegaGrupos: o que o diretório faz, responsabilidades, sugestões, denúncias e remoção de grupos e canais.",
  path: "/termos",
});

export default function Page() {
  return (
    <TextPage title="Termos de uso" path="/termos">
      <p>Última atualização: 27 de dezembro de 2026.</p>
      <h2>O serviço</h2>
      <p>
        O MegaGrupos é um catálogo gratuito de links para grupos e canais públicos do Telegram, com
        busca e categorias. Não há cadastro nem serviço pago.{" "}
        {siteConfig.operatorName && `O responsável pelo site é ${siteConfig.operatorName}. `}
        Não administramos as comunidades listadas e não temos vínculo com o Telegram.
      </p>
      <h2>Links e conteúdo de terceiros</h2>
      <p>
        Cada grupo ou canal é de quem o publica e administra. Ao abrir um link, você passa a usar o
        Telegram, sujeito aos termos dele. Ofertas, preços, cupons e promessas vistos nas
        comunidades não são nossos, e muitos canais usam links de afiliado. Confira antes de comprar
        e não envie dinheiro nem dados pessoais a desconhecidos.
      </p>
      <h2>Disponibilidade e exatidão</h2>
      <p>
        Nomes, descrições e links podem ficar desatualizados. O site e as fichas podem mudar ou sair
        do ar a qualquer momento. Nada aqui limita direitos que a lei garante a você.
      </p>
      <h2>Sugestões</h2>
      <p>
        Ao sugerir uma comunidade, você declara que o link é público e que o envio não viola
        direitos de ninguém. Podemos recusar, editar o texto ou remover, sem obrigação de publicar.
      </p>
      <h2>Uso permitido</h2>
      <p>
        Não use o site para atividades ilegais, não tente prejudicar seu funcionamento e não copie o
        catálogo em massa.
      </p>
      <h2>Denúncia e remoção</h2>
      <p>
        Responsáveis por comunidades, titulares de direitos e qualquer pessoa afetada podem pedir
        correção ou remoção por <MailLink subject="Pedido de remoção" />. Informe o endereço da
        página e o motivo. Podemos suspender a ficha enquanto analisamos.
      </p>
      <h2>Mudanças e lei aplicável</h2>
      <p>
        Estes termos podem ser atualizados, com a data indicada no topo. Aplica-se a lei brasileira.
      </p>
    </TextPage>
  );
}
