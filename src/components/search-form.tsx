export function SearchForm({ defaultValue = "", id }: { defaultValue?: string; id: string }) {
  return (
    <form action="/busca" method="get" role="search" className="flex w-full gap-2">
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
        placeholder="Buscar por assunto ou nome"
        className="min-w-0 flex-1 rounded-lg border border-neutral-300 bg-white px-4 py-2.5 text-base focus-visible:outline-2 focus-visible:outline-emerald-700"
      />
      <button
        type="submit"
        className="rounded-lg bg-emerald-800 px-4 py-2.5 font-semibold text-white hover:bg-emerald-900"
      >
        Buscar
      </button>
    </form>
  );
}
