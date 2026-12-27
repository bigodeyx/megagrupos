import { AdultPage } from "@/components/adult/listing";
import { requireAdultSection } from "@/lib/adult/gate";

export default async function Page() {
  await requireAdultSection();
  return (
    <AdultPage title="Regras e remoção" intro="Proposta, ainda sem revisão jurídica.">
      <div className="max-w-2xl space-y-4 [&_h2]:text-xl [&_h2]:font-bold [&_ul]:list-disc [&_ul]:pl-6">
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
      </div>
    </AdultPage>
  );
}
