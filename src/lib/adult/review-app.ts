// Review screen for the owner's computer only (scripts/adult-review.ts). It is not part of the
// site: nothing here is a route, and it listens on 127.0.0.1.
import {
  decisionProblem,
  openCategories,
  situation,
  type BaseRecord,
  type Decision,
  type Decisions,
} from "./decisions.ts";
import { REVIEW_CHECKS } from "./records.ts";

const LABELS: Record<(typeof REVIEW_CHECKS)[number], string> = {
  adultsOnly: "Só adultos, sem nenhum sinal de menor de idade",
  consent: "Sem material vazado ou íntimo de terceiros sem consentimento",
  noSaleOfUnverified: "Não vende material de origem desconhecida",
  linkAndPostsSeen: "Abri o link e li as publicações",
  lawful: "Nada ilegal é oferecido ali",
  adultRating: "A classificação correta é 18 anos",
};

/** Values of the "situação" filter. */
const STATES = {
  pending: "Pendentes de revisão",
  approved: "Aprovadas",
  rejected: "Rejeitadas",
  minor: "Marcadas com sinal de menor",
  quarantine: "Quarentena (alerta de segurança)",
  inactive: "Link inativo",
  technical: "Problema técnico",
  duplicate: "Duplicadas",
} as const;
type State = keyof typeof STATES;

const LINKS = {
  active: "link ativo",
  inactive: "link inativo",
  unchecked: "link não conferido",
  none: "sem endereço",
};
const PAGE = 30;

export interface ReviewState {
  base: BaseRecord[];
  decisions: Decisions;
  /** Random per start: a form of another page cannot know it. */
  token: string;
  port: number;
  save(decisions: Decisions): void;
  today(): string;
}

export interface Reply {
  status: number;
  headers: Record<string, string>;
  body: string;
}

const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );

const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  "referrer-policy": "same-origin",
  "cache-control": "no-store",
};

const reply = (status: number, body: string): Reply => ({ status, headers: HEADERS, body });

function stateOf(state: ReviewState, record: BaseRecord): State {
  const decision = state.decisions[record.id];
  if (decision) return decision.status;
  const now = situation(record);
  return now === "eligible" ? "pending" : now;
}

interface Filter {
  q: string;
  cat: string;
  sit: string;
}

const readFilter = (params: URLSearchParams): Filter => ({
  q: (params.get("q") ?? "").slice(0, 80),
  cat: params.get("cat") ?? "",
  sit: params.get("sit") ?? "pending",
});

const query = (filter: Filter, extra: Record<string, string> = {}) =>
  escape(new URLSearchParams({ ...filter, ...extra }).toString());

const fold = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

const select = (state: ReviewState, filter: Filter) =>
  state.base.filter(
    (record) =>
      (!filter.q || fold(record.title).includes(fold(filter.q))) &&
      (!filter.cat || record.category === filter.cat) &&
      (filter.sit === "all" || stateOf(state, record) === filter.sit),
  );

function progress(state: ReviewState) {
  const count: Partial<Record<State, number>> = {};
  for (const record of state.base) {
    const key = stateOf(state, record);
    count[key] = (count[key] ?? 0) + 1;
  }
  const reviewed = (count.approved ?? 0) + (count.rejected ?? 0) + (count.minor ?? 0);
  return { count, reviewed };
}

const header = (state: ReviewState) => {
  const { count, reviewed } = progress(state);
  const pending = count.pending ?? 0;
  return `<p><strong>${reviewed} revisadas · ${pending} pendentes</strong> · ${count.approved ?? 0} aprovadas · ${state.base.length} registros</p>
<progress value="${reviewed}" max="${reviewed + pending || 1}"></progress>`;
};

const options = (entries: [string, string][], chosen: string) =>
  entries
    .map(
      ([value, label]) =>
        `<option value="${value}"${value === chosen ? " selected" : ""}>${escape(label)}</option>`,
    )
    .join("");

function list(state: ReviewState, filter: Filter, page: number): Reply {
  const found = select(state, filter);
  const pages = Math.max(1, Math.ceil(found.length / PAGE));
  const current = Math.min(Math.max(1, page || 1), pages);
  const { count } = progress(state);
  const categories = [...new Set(state.base.map((r) => r.category))].sort();
  const rows = found
    .slice((current - 1) * PAGE, current * PAGE)
    .map((record) => {
      const notes = [...record.security, ...record.technical, ...record.alerts];
      return `<li><a href="/item?id=${record.id}&${query(filter)}">${escape(record.title)}</a>
<small>${escape(record.category)} · ${LINKS[record.link]} · ${STATES[stateOf(state, record)]}${notes.length ? ` · ${escape(notes.join("; "))}` : ""}</small></li>`;
    })
    .join("");
  const nav = [
    current > 1 ? `<a href="/?${query(filter, { p: String(current - 1) })}">← anterior</a>` : "",
    `página ${current} de ${pages}`,
    current < pages ? `<a href="/?${query(filter, { p: String(current + 1) })}">próxima →</a>` : "",
  ].join(" · ");
  return reply(
    200,
    layout(`${header(state)}
<form method="get" action="/">
<input name="q" placeholder="Pesquisar pelo nome" value="${escape(filter.q)}">
<select name="cat">${options([["", "Todas as categorias"], ...categories.map((c): [string, string] => [c, c])], filter.cat)}</select>
<select name="sit">${options([...Object.entries(STATES).map(([k, v]): [string, string] => [k, `${v} (${count[k as State] ?? 0})`]), ["all", "Todas as situações"]], filter.sit)}</select>
<button>Filtrar</button></form>
<p>${found.length} encontradas</p><ul>${rows}</ul><p>${nav}</p>`),
  );
}

function item(state: ReviewState, id: string, filter: Filter, error = "", typed?: Decision): Reply {
  const record = state.base.find((r) => r.id === id);
  if (!record) return reply(404, layout(`<p>Não encontrada. <a href="/">Voltar</a></p>`));
  const saved = state.decisions[record.id];
  const current = typed ?? saved;
  const by = current?.by ?? Object.values(state.decisions).at(-1)?.by ?? "";
  const eligible = situation(record) === "eligible";
  const address = record.telegramUsername ?? (record.inviteCode ? `+${record.inviteCode}` : "");
  const group = (title: string, items: string[], tone: string) =>
    items.length
      ? `<p class="${tone}"><strong>${title}:</strong> ${escape(items.join("; "))}.</p>`
      : "";
  // Nothing comes ticked, not even when reviewing again.
  const boxes = REVIEW_CHECKS.map(
    (check) =>
      `<label><input type="checkbox" name="check" value="${check}"> ${escape(LABELS[check])}</label>`,
  ).join("");
  const categories = openCategories().map((c): [string, string] => [c.slug, c.name]);
  return reply(
    error ? 400 : 200,
    layout(`${header(state)}
<p><a href="/?${query(filter)}">← voltar à lista</a></p>
<h2>${escape(record.title)}</h2>
<p>${record.type === "channel" ? "Canal" : "Grupo"} · ${LINKS[record.link]} · ${STATES[stateOf(state, record)]}
${address && !record.security.length ? ` · <a href="https://t.me/${escape(address)}" rel="noreferrer noopener" target="_blank">abrir no Telegram</a>` : ""}</p>
${group("Alerta de segurança (quarentena, não pode ser aprovada)", record.security, "danger")}
${group("Problema técnico", record.technical, "tech")}
${group("Atenção ao conferir", record.alerts, "warn")}
<p class="warn">Se houver qualquer sinal de menor: saia, não baixe, não copie nem capture a tela, e use o botão vermelho.</p>
${error ? `<p role="alert" class="danger">${escape(error)}</p>` : ""}
<form method="post" action="/item">
<input type="hidden" name="token" value="${state.token}"><input type="hidden" name="id" value="${record.id}">
<input type="hidden" name="q" value="${escape(filter.q)}"><input type="hidden" name="cat" value="${escape(filter.cat)}"><input type="hidden" name="sit" value="${escape(filter.sit)}">
${
  eligible
    ? `<label>Categoria <select name="category">${options(categories, current?.category ?? record.category)}</select></label>
<label>Descrição<textarea name="description" rows="3" maxlength="2000">${escape(current?.description ?? record.description)}</textarea></label>
<fieldset><legend>Confirme cada item que você viu</legend>${boxes}</fieldset>`
    : ""
}
<label>Seu nome <input name="by" maxlength="60" value="${escape(by)}"></label>
<p>${eligible ? '<button name="status" value="approved">Aprovar</button> ' : ""}<button name="status" value="rejected">Rejeitar</button> <button name="status" value="minor" class="stop">Sinal de menor</button></p>
</form>`),
  );
}

const layout = (content: string) => `<!doctype html><html lang="pt-BR"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Revisão +18 (local)</title>
<style>body{font:16px/1.5 system-ui;max-width:44rem;margin:1.5rem auto;padding:0 1rem}
label{display:block;margin:.5rem 0}textarea{width:100%;font:inherit}input,select,button{font:inherit;padding:.4rem}
progress{width:100%}li{margin:.4rem 0}small{display:block;color:#555}
.stop{background:#b91c1c;color:#fff}.warn,.danger,.tech{padding:.5rem;border-radius:.4rem}
.warn{background:#fef3c7}.danger{background:#fee2e2}.tech{background:#e0e7ff}</style>
<h1>Revisão individual +18</h1>${content}</html>`;

export function handleReview(
  state: ReviewState,
  request: { method: string; url: string; host: string; body: string },
): Reply {
  // Another site can point a name at this machine: only the local names are answered.
  if (![`127.0.0.1:${state.port}`, `localhost:${state.port}`].includes(request.host)) {
    return reply(403, "forbidden");
  }
  const url = new URL(request.url, "http://local");
  if (request.method === "GET") {
    const filter = readFilter(url.searchParams);
    if (url.pathname === "/") return list(state, filter, Number(url.searchParams.get("p")));
    if (url.pathname === "/item") return item(state, url.searchParams.get("id") ?? "", filter);
    return reply(404, "not found");
  }
  if (request.method !== "POST" || url.pathname !== "/item") return reply(405, "not allowed");
  const form = new URLSearchParams(request.body);
  if (form.get("token") !== state.token) return reply(403, "forbidden");
  const record = state.base.find((r) => r.id === form.get("id"));
  const status = form.get("status");
  if (!record || (status !== "approved" && status !== "rejected" && status !== "minor")) {
    return reply(400, "invalid");
  }
  const filter = readFilter(form);
  const decision: Decision = {
    status,
    by: (form.get("by") ?? "").trim().slice(0, 60),
    date: state.today(),
    checks: form.getAll("check"),
    category: form.get("category") ?? record.category,
    description: (form.get("description") ?? "").trim().slice(0, 2000),
  };
  const problem = decisionProblem(record, decision);
  if (problem) return item(state, record.id, filter, problem, decision);
  // The next one of the same list, found before this one leaves it.
  const before = select(state, filter);
  const next = before[before.findIndex((r) => r.id === record.id) + 1];
  state.decisions[record.id] = decision;
  state.save(state.decisions);
  const location = next
    ? `/item?${new URLSearchParams({ id: next.id, ...filter })}`
    : `/?${new URLSearchParams({ ...filter })}`;
  return { status: 303, headers: { ...HEADERS, location }, body: "" };
}
