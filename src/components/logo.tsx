/** Two overlapping conversation bubbles: groups that meet. */
export function LogoMark({ className = "size-9" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 40 40"
      aria-hidden="true"
      focusable="false"
      className={`shrink-0 ${className}`}
    >
      <rect width="40" height="40" rx="11" fill="#1459e6" />
      <path
        d="M9 13a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4h-6l-5 4v-4.3A4 4 0 0 1 9 19z"
        fill="#fff"
        opacity=".55"
      />
      <path
        d="M15 18a4 4 0 0 1 4-4h9a4 4 0 0 1 4 4v5a4 4 0 0 1-3 3.9V31l-5-4h-5a4 4 0 0 1-4-4z"
        fill="#fff"
      />
    </svg>
  );
}

export function Logo({ inverted = false }: { inverted?: boolean }) {
  return (
    <span className="flex items-center gap-2.5">
      <LogoMark />
      <span
        className={`font-display text-xl font-bold tracking-tight ${inverted ? "text-white" : "text-ink"}`}
      >
        Mega<span className={inverted ? "text-brand-300" : "text-brand-600"}>Grupos</span>
      </span>
    </span>
  );
}
