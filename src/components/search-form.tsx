import { Icon } from "./icons";

export function SearchForm({ defaultValue = "", id }: { defaultValue?: string; id: string }) {
  return (
    <form
      action="/busca"
      method="get"
      role="search"
      className="border-line shadow-card focus-within:border-brand-500 focus-within:ring-brand-100 flex w-full items-center gap-2 rounded-2xl border bg-white p-1.5 pl-4 focus-within:ring-4"
    >
      <Icon name="search" className="text-muted size-5" />
      <label htmlFor={id} className="sr-only">
        Buscar grupos e canais
      </label>
      <input
        id={id}
        type="search"
        name="q"
        defaultValue={defaultValue}
        maxLength={80}
        required
        placeholder="Assunto ou nome"
        className="text-ink min-w-0 flex-1 bg-transparent py-2.5 text-base outline-none placeholder:text-slate-500"
      />
      <button
        type="submit"
        className="bg-brand-600 hover:bg-brand-700 rounded-xl px-5 py-2.5 font-semibold text-white"
      >
        Buscar
      </button>
    </form>
  );
}
