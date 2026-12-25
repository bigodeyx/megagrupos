import { TextPage } from "@/components/text-page";
import { pageMetadata } from "@/lib/seo";

export const metadata = pageMetadata({
  title: "Sobre o MegaGrupos",
  description: "O que é o MegaGrupos, como o catálogo é montado e o que ele não faz.",
  path: "/sobre",
});

export default function Page() {
  return (
    <TextPage title="Sobre o MegaGrupos" path="/sobre">
      <p>
        O MegaGrupos é um diretório independente de grupos e canais públicos do Telegram, em
        português. Ele existe para ajudar você a encontrar comunidades por assunto.
      </p>
      <h2>Como o catálogo é montado</h2>
      <p>
        As comunidades são incluídas manualmente, a partir de links públicos. A presença na lista
        não é recomendação nem garantia sobre o conteúdo, e um link pode mudar ou deixar de
        funcionar.
      </p>
      <h2>O que não publicamos</h2>
      <p>
        Não publicamos conteúdo adulto, ilegal, fraudulento, íntimo sem consentimento ou que coloque
        menores em risco.
      </p>
      <p>O MegaGrupos não tem vínculo com o Telegram.</p>
    </TextPage>
  );
}
