import { MailLink } from "@/components/mail-link";
import { TextPage } from "@/components/text-page";
import { pageMetadata } from "@/lib/seo";
import { readSubmissionConfig } from "@/lib/submissions/config";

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
      {readSubmissionConfig() && (
        <>
          <h2>Sugestões pelo formulário</h2>
          <p>
            Guardamos o que você enviar para revisar a sugestão; o e-mail é opcional, não é
            publicado e serve só para falar sobre o envio. Uma sugestão não analisada é apagada em
            90 dias; o e-mail de uma analisada, em 30 dias após a decisão. Para limitar abusos,
            guardamos por 24 horas um código derivado do seu endereço IP, não o próprio endereço. O
            formulário usa o Cloudflare Turnstile, que recebe dados do seu navegador para distinguir
            pessoas de robôs. Você pode pedir a exclusão por e-mail.
          </p>
        </>
      )}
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
