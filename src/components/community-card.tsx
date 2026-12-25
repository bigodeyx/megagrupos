import Link from "next/link";
import { communityPath, typeLabel, type Community } from "@/lib/catalog";

export function Avatar({ title }: { title: string }) {
  return (
    <span
      aria-hidden="true"
      className="flex size-11 shrink-0 items-center justify-center rounded-full bg-emerald-100 text-lg font-bold text-emerald-900"
    >
      {Array.from(title)[0]?.toUpperCase()}
    </span>
  );
}

export function CommunityGrid({ items }: { items: Community[] }) {
  return (
    <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {items.map((community) => (
        <li
          key={community.slug}
          className="relative flex gap-3 rounded-xl border border-neutral-200 p-4 hover:border-emerald-700"
        >
          <Avatar title={community.title} />
          <div className="min-w-0">
            <h3 className="font-semibold break-words">
              {/* The pseudo-element makes the whole card clickable with a single link. */}
              <Link
                href={communityPath(community)}
                prefetch={false}
                className="after:absolute after:inset-0"
              >
                {community.title}
              </Link>
            </h3>
            <p className="text-xs font-medium text-emerald-800">{typeLabel[community.type]}</p>
            <p className="mt-1 line-clamp-2 text-sm text-neutral-700">{community.description}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}
