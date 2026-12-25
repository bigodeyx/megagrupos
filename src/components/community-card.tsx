import Link from "next/link";
import { communityPath, typeLabel, type Community } from "@/lib/catalog";
import { Icon } from "./icons";

const TONES = [
  "from-brand-500 to-brand-800",
  "from-sky-500 to-brand-700",
  "from-indigo-500 to-indigo-800",
  "from-slate-600 to-ink",
  "from-cyan-600 to-sky-800",
] as const;

/** The same community always gets the same colour; no image is downloaded. */
export function Avatar({ title, size = "size-12 text-lg" }: { title: string; size?: string }) {
  const initials = title
    .split(/\s+/)
    .map((word) => Array.from(word).find((char) => /[\p{L}\p{N}]/u.test(char)))
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase();
  const tone = Array.from(title).reduce((sum, char) => sum + char.codePointAt(0)!, 0);
  return (
    <span
      aria-hidden="true"
      className={`font-display flex shrink-0 items-center justify-center rounded-2xl bg-linear-to-br font-bold text-white ${size} ${TONES[tone % TONES.length]}`}
    >
      {initials}
    </span>
  );
}

export function TypeBadge({ type }: { type: Community["type"] }) {
  return (
    <span className="bg-brand-50 text-brand-700 inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold">
      <Icon name={type} className="size-3.5" />
      {typeLabel[type]}
    </span>
  );
}

export function CommunityGrid({ items }: { items: Community[] }) {
  return (
    <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {items.map((community) => (
        <li
          key={community.slug}
          className="group border-line shadow-card hover:border-brand-300 hover:shadow-lift relative flex flex-col gap-3 rounded-2xl border bg-white p-5 transition duration-200 motion-safe:hover:-translate-y-0.5"
        >
          <div className="flex items-center gap-3">
            <Avatar title={community.title} />
            <div className="min-w-0 space-y-1">
              <h3 className="text-ink leading-snug font-semibold break-words">
                {/* The pseudo-element makes the whole card clickable with a single link. */}
                <Link
                  href={communityPath(community)}
                  prefetch={false}
                  className="after:absolute after:inset-0 after:rounded-2xl"
                >
                  {community.title}
                </Link>
              </h3>
              <TypeBadge type={community.type} />
            </div>
          </div>
          <p className="text-muted line-clamp-3 text-sm leading-relaxed">{community.description}</p>
          <p
            aria-hidden="true"
            className="text-brand-700 mt-auto flex items-center gap-1 pt-1 text-sm font-semibold"
          >
            Ver detalhes
            <Icon name="arrow" className="size-4 transition group-hover:translate-x-1" />
          </p>
        </li>
      ))}
    </ul>
  );
}
