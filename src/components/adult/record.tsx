import Link from "next/link";
import { notFound } from "next/navigation";
import { AgeGate } from "@/components/adult/age-gate";
import { AdultPage, adultPath } from "@/components/adult/listing";
import { TypeBadge } from "@/components/community-card";
import { adultCategory, adultList } from "@/lib/adult/catalog";
import { hasAdultAccess } from "@/lib/adult/gate";
import type { CommunityType } from "@/lib/catalog/types";

export async function AdultRecord({ type, slug }: { type: CommunityType; slug: string }) {
  const allowed = await hasAdultAccess();
  // Suspended and closed records are not in the list, so they answer 404.
  const record = (await adultList({ type })).find((c) => c.slug === slug);
  if (!record) notFound();
  if (!allowed) return <AgeGate path={adultPath(record)} />;
  const category = adultCategory(record.category)!;
  const address =
    record.telegramUsername ?? (record.inviteCode ? `+${record.inviteCode}` : undefined);
  return (
    <AdultPage title={record.title}>
      <p className="flex flex-wrap items-center gap-3">
        <TypeBadge type={record.type} />
        <Link
          href={`/adultos/categoria/${category.slug}`}
          className="text-brand-700 text-sm font-semibold underline"
        >
          {category.name}
        </Link>
      </p>
      <p className="text-ink/90 max-w-2xl text-lg">{record.description}</p>
      {address ? (
        <p>
          <a
            href={`https://t.me/${address}`}
            rel="nofollow noopener noreferrer"
            target="_blank"
            className="bg-brand-600 inline-block rounded-xl px-6 py-3 font-semibold text-white"
          >
            Abrir no Telegram
          </a>
        </p>
      ) : (
        <p className="border-line text-muted max-w-md rounded-2xl border border-dashed p-4 text-sm">
          Sem link para o Telegram: este registro é fictício.
        </p>
      )}
      <Link
        href={`/adultos/denunciar?ficha=${record.slug}`}
        className="text-brand-700 font-semibold underline"
      >
        Denunciar ou pedir remoção
      </Link>
    </AdultPage>
  );
}
