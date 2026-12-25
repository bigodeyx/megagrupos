import Link from "next/link";
import { Icon } from "./icons";

export function EmptyState({ children }: { children: string }) {
  return (
    <div className="border-brand-200 bg-surface flex flex-col items-center gap-4 rounded-3xl border border-dashed px-6 py-12 text-center">
      <span className="text-brand-600 shadow-card flex size-14 items-center justify-center rounded-2xl bg-white">
        <Icon name="group" className="size-7" />
      </span>
      <p className="text-ink max-w-md text-lg font-semibold">{children}</p>
      <p className="text-muted max-w-md text-sm">
        Conhece uma comunidade pública que vale a pena? Envie a sugestão.
      </p>
      <Link
        href="/adicionar"
        prefetch={false}
        className="bg-brand-600 hover:bg-brand-700 rounded-full px-5 py-2.5 text-sm font-semibold text-white"
      >
        Sugira um grupo ou canal
      </Link>
    </div>
  );
}
