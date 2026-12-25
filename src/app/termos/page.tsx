import { MailLink } from "@/components/mail-link";
import { TextPage } from "@/components/text-page";
import { pageMetadata } from "@/lib/seo";

export const metadata = pageMetadata({
  title: "Termos de uso",
  description: "Condições para usar o MegaGrupos.",
  path: "/termos",
});

export default function Page() {
  return (
    <TextPage title="Termos de uso" path="/termos">
      <p>Última atualização: 25 de dezembro de 2026.</p>
      <h2>O serviço</h2>
      <p>
        O MegaGrupos lista links para grupos e canais públicos do Telegram. Não administra essas
        comunidades e não tem vínculo com o Telegram.
      </p>
      <h2>Responsabilidade</h2>
      <p>
        O conteúdo de cada grupo ou canal é de quem o publica e administra. Ao abrir um link, você
        passa a usar o Telegram, sujeito aos termos dele. Não garantimos que um link continue ativo
        nem que o conteúdo seja correto.
      </p>
      <h2>Uso permitido</h2>
      <p>
        Não use o site para atividades ilegais nem tente prejudicar seu funcionamento ou coletar o
        catálogo em massa.
      </p>
      <h2>Remoção</h2>
      <p>
        Responsáveis por comunidades, titulares de direitos e qualquer pessoa afetada podem pedir
        correção ou remoção por <MailLink subject="Pedido de remoção" />.
      </p>
    </TextPage>
  );
}
