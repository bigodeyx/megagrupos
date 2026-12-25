import { MailLink } from "@/components/mail-link";
import { TextPage } from "@/components/text-page";
import { pageMetadata } from "@/lib/seo";

export const metadata = pageMetadata({
  title: "Política de privacidade",
  description: "Quais dados o MegaGrupos trata e como exercer os seus direitos pela LGPD.",
  path: "/politica-de-privacidade",
});

export default function Page() {
  return (
    <TextPage title="Política de privacidade" path="/politica-de-privacidade">
      <p>Última atualização: 25 de dezembro de 2026.</p>
      <h2>O que o site coleta</h2>
      <p>
        O site não tem cadastro, não usa cookies próprios e não usa ferramentas de análise ou
        publicidade.
      </p>
      <h2>Registros técnicos</h2>
      <p>
        Como em qualquer site, o provedor de hospedagem pode registrar endereço IP, data, hora,
        página acessada (incluindo o termo de uma busca) e navegador, para segurança e
        funcionamento.
      </p>
      <h2>E-mails</h2>
      <p>
        Se você nos escrever, usaremos o seu endereço e a mensagem apenas para responder e tratar o
        pedido.
      </p>
      <h2>Seus direitos</h2>
      <p>
        Pela Lei Geral de Proteção de Dados (Lei 13.709/2018), você pode pedir acesso, correção ou
        exclusão dos seus dados por <MailLink subject="Privacidade" />.
      </p>
    </TextPage>
  );
}
