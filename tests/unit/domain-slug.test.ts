import { describe, expect, it } from "vitest";
import { RESERVED_SLUGS, SLUG_MAX_LENGTH } from "../../src/db/reserved-slugs.ts";
import {
  generateSlug,
  isReservedSlug,
  isValidSlug,
  slugCandidates,
  slugifyTitle,
} from "../../src/domain/slug.ts";

// All titles are fictional.
const group = { type: "group" } as const;
const channel = { type: "channel" } as const;

describe("generateSlug", () => {
  it.each([
    ["Educação Infantil", "educacao-infantil"],
    ["  Grupo   de  Estudos!!!  ", "grupo-de-estudos"],
    ["Programação & Tecnologia", "programacao-tecnologia"],
    ["Ação e Reação", "acao-e-reacao"],
    ["São João da Boa Vista", "sao-joao-da-boa-vista"],
    ["Crônicas do Além", "cronicas-do-alem"],
    ["Pingüim Açaí", "pinguim-acai"],
    ["Straße", "strasse"],
    ["ÆØ ŁÓDŹ", "aeo-lodz"],
    ["Ünï Cödé", "uni-code"],
    ["MAIÚSCULAS E minúsculas", "maiusculas-e-minusculas"],
    ["Rock_n_Roll 80's", "rock-n-roll-80-s"],
    ["Futebol 2026", "futebol-2026"],
    ["123", "123"],
    ["a---b", "a-b"],
    ["--hífens--", "hifens"],
    ["café com leite", "cafe-com-leite"],
    ["Dicas de TI / Dev", "dicas-de-ti-dev"],
    ["Notícias (Brasil)", "noticias-brasil"],
    ["Jogos\tOnline\nGratis", "jogos-online-gratis"],
  ])("turns %j into %j", (title, expected) => {
    expect(generateSlug(title, group)).toBe(expected);
  });

  it("decomposed and precomposed accents give the same slug", () => {
    expect(generateSlug("Educac\u0327a\u0303o", group)).toBe(generateSlug("Educação", group));
  });

  it.each(["🔥🔥🔥", "Привет", "你好", "!!!", "...", "   ", "", "—–—", "✨ ✨"])(
    "falls back when %j has nothing usable",
    (title) => {
      expect(generateSlug(title, group)).toBe("grupo-sem-titulo");
      expect(generateSlug(title, channel)).toBe("canal-sem-titulo");
    },
  );

  it("the fallback uses the username when there is one", () => {
    expect(generateSlug("🔥", { type: "channel", username: "Canal_Exemplo" })).toBe(
      "canal-canal-exemplo",
    );
    expect(generateSlug("Привет", { type: "group", username: "grupo_de_teste" })).toBe(
      "grupo-grupo-de-teste",
    );
    expect(generateSlug("!!!", { type: "group", username: "___" })).toBe("grupo-sem-titulo");
  });

  it.each([...RESERVED_SLUGS].filter(isValidSlugLike))(
    "never returns the reserved slug %s",
    (reserved) => {
      const slug = generateSlug(reserved, group);
      expect(isReservedSlug(slug)).toBe(false);
      expect(slug).toBe(`grupo-${reserved}`);
    },
  );

  it("reserved matching happens after normalisation, so spelling tricks do not help", () => {
    expect(generateSlug("ADMIN", group)).toBe("grupo-admin");
    expect(generateSlug("  Grupos  ", group)).toBe("grupo-grupos");
    expect(generateSlug("Ádmin", channel)).toBe("canal-admin");
    expect(generateSlug("A.P.I", group)).toBe("a-p-i"); // not reserved after normalisation
  });

  it.each([
    ["x", "grupo-x"],
    ["ab", "grupo-ab"],
    ["12", "grupo-12"],
    ["C++", "grupo-c"],
    ["abc", "abc"],
  ])("pads titles that are too short: %j -> %j", (title, expected) => {
    expect(generateSlug(title, group)).toBe(expected);
  });

  it("uses the prefix of the community type", () => {
    expect(generateSlug("ab", channel)).toBe("canal-ab");
    expect(generateSlug("api", channel)).toBe("canal-api");
  });
});

describe("generateSlug: length", () => {
  it("cuts long titles at a hyphen boundary, within 80 characters, without a trailing hyphen", () => {
    const slug = generateSlug("palavra ".repeat(40), group);
    expect(slug.length).toBeLessThanOrEqual(SLUG_MAX_LENGTH);
    expect(slug.endsWith("-")).toBe(false);
    expect(slug).toBe(Array(10).fill("palavra").join("-"));
  });

  it("hard-cuts a single very long word", () => {
    expect(generateSlug("a".repeat(200), group)).toBe("a".repeat(80));
  });

  it("keeps exactly 80 characters when they fit", () => {
    const title = "a".repeat(80);
    expect(generateSlug(title, group)).toBe(title);
  });

  it("does not leave a hyphen when the cut lands on one", () => {
    const title = `${"a".repeat(79)} bbbbb`;
    const slug = generateSlug(title, group);
    expect(slug).toBe("a".repeat(79));
  });

  it("slugifyTitle of a very long title is valid", () => {
    expect(isValidSlug(slugifyTitle("Título ".repeat(100)))).toBe(true);
  });
});

describe("slugCandidates", () => {
  it("proposes the base slug, then numbered suffixes starting at 2", () => {
    expect(slugCandidates("Educação", group, 5)).toEqual([
      "educacao",
      "educacao-2",
      "educacao-3",
      "educacao-4",
      "educacao-5",
    ]);
  });

  it("returns exactly the requested number of distinct candidates", () => {
    for (const count of [1, 2, 10, 50, 100]) {
      const list = slugCandidates("Grupo de Estudos", group, count);
      expect(list).toHaveLength(count);
      expect(new Set(list).size).toBe(count);
    }
    expect(slugCandidates("x", group, 0)).toEqual([]);
  });

  it("keeps long bases within 80 characters once the suffix is added", () => {
    const list = slugCandidates("a".repeat(200), group, 120);
    for (const slug of list) {
      expect(slug.length).toBeLessThanOrEqual(SLUG_MAX_LENGTH);
      expect(isValidSlug(slug)).toBe(true);
    }
    expect(new Set(list).size).toBe(120);
    expect(list[1]?.endsWith("-2")).toBe(true);
    expect(list[119]?.endsWith("-120")).toBe(true);
  });

  it("suffixes never create a reserved slug from a non-reserved base", () => {
    for (const slug of slugCandidates("api", group, 30)) expect(isReservedSlug(slug)).toBe(false);
  });

  it("is deterministic: the same inputs always give the same candidates", () => {
    expect(slugCandidates("Mesmo Título", group, 8)).toEqual(
      slugCandidates("Mesmo Título", group, 8),
    );
  });

  it("different titles that collapse to the same slug start with the same candidate (the database breaks the tie)", () => {
    expect(generateSlug("Educação!", group)).toBe(generateSlug("educacao", group));
  });
});

describe("slug properties", () => {
  it("every generated slug is valid, non-reserved and at least three characters, for varied titles", () => {
    // Fixed-seed generator; characters from several scripts and symbols.
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const alphabet = [
      "a",
      "Z",
      "é",
      "ç",
      "ã",
      "0",
      "9",
      " ",
      "-",
      "_",
      "!",
      "/",
      "🔥",
      "я",
      "中",
      "ß",
      "ø",
      "\u0301",
      "\u200b",
      "\n",
    ];
    for (let i = 0; i < 2000; i++) {
      const length = Math.floor(next() * 120);
      let title = "";
      for (let j = 0; j < length; j++)
        title += alphabet[Math.floor(next() * alphabet.length)] ?? "";
      for (const type of ["group", "channel"] as const) {
        for (const slug of slugCandidates(
          title,
          { type, username: i % 2 ? "abc_def" : undefined },
          3,
        )) {
          expect(isValidSlug(slug), JSON.stringify([title, slug])).toBe(true);
          expect(slug.length).toBeGreaterThanOrEqual(3);
          expect(isReservedSlug(slug)).toBe(false);
        }
      }
    }
  });

  it("isValidSlug matches the database format", () => {
    for (const ok of ["abc", "a-b", "a1-b2-c3", "1", "a".repeat(80)])
      expect(isValidSlug(ok)).toBe(true);
    for (const bad of ["", "-a", "a-", "a--b", "A", "a_b", "a b", "á", "a".repeat(81)])
      expect(isValidSlug(bad)).toBe(false);
  });
});

function isValidSlugLike(slug: string): boolean {
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug);
}
