import Link from "next/link";

export function EmptyState({ children }: { children: string }) {
  return (
    <div className="rounded-xl border border-dashed border-neutral-300 p-8 text-center">
      <p className="text-neutral-700">{children}</p>
      <p className="mt-3">
        <Link href="/adicionar" className="font-semibold text-emerald-800 underline">
          Sugira um grupo ou canal
        </Link>
      </p>
    </div>
  );
}
