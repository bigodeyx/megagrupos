import { describe, expect, it } from "vitest";
import {
  resolveSlug,
  type EntityRef,
  type Scope,
  type SlugLookup,
  type SlugResolution,
} from "../../src/domain/slug-resolution.ts";

const entity = (slug: string, scope: Scope, status = "published"): EntityRef => ({
  slug,
  scope,
  status,
});
const lookup = (overrides: Partial<SlugLookup>): SlugLookup => ({
  requestedSlug: "exemplo",
  routeScope: "general",
  live: null,
  historical: null,
  ...overrides,
});
const NOT_FOUND: SlugResolution = { kind: "not_found" };

describe("resolveSlug: live slugs", () => {
  it("serves a published entity in the same scope", () => {
    expect(resolveSlug(lookup({ live: entity("exemplo", "general") }))).toEqual({
      kind: "found",
      slug: "exemplo",
    });
    expect(resolveSlug(lookup({ routeScope: "adult", live: entity("exemplo", "adult") }))).toEqual({
      kind: "found",
      slug: "exemplo",
    });
  });

  it.each(["pending", "rejected", "suspended", "draft", "hidden", "desconhecido", ""])(
    "a %j entity is not found (never revealed)",
    (status) => {
      expect(resolveSlug(lookup({ live: entity("exemplo", "general", status) }))).toEqual(
        NOT_FOUND,
      );
    },
  );

  it("an archived entity is gone", () => {
    expect(resolveSlug(lookup({ live: entity("exemplo", "general", "archived") }))).toEqual({
      kind: "gone",
    });
  });

  it("scopes are isolated both ways: not found, never a redirect or a different status", () => {
    expect(
      resolveSlug(lookup({ routeScope: "general", live: entity("exemplo", "adult") })),
    ).toEqual(NOT_FOUND);
    expect(
      resolveSlug(lookup({ routeScope: "adult", live: entity("exemplo", "general") })),
    ).toEqual(NOT_FOUND);
    // even when the entity is archived: no "gone" that would confirm it exists in the other scope
    expect(
      resolveSlug(lookup({ routeScope: "general", live: entity("exemplo", "adult", "archived") })),
    ).toEqual(NOT_FOUND);
  });

  it("a live entity whose slug differs from the request is not trusted", () => {
    expect(resolveSlug(lookup({ live: entity("outro", "general") }))).toEqual(NOT_FOUND);
  });
});

describe("resolveSlug: historical slugs (pending item P1)", () => {
  const old = (current: EntityRef) => lookup({ requestedSlug: "antigo", historical: current });

  it("redirects permanently to the CURRENT slug of a published entity in the same scope", () => {
    expect(resolveSlug(old(entity("atual", "general")))).toEqual({
      kind: "redirect",
      to: "atual",
      permanent: true,
    });
    expect(resolveSlug({ ...old(entity("atual", "adult")), routeScope: "adult" })).toEqual({
      kind: "redirect",
      to: "atual",
      permanent: true,
    });
  });

  it("never redirects a general URL to an entity that is adult today", () => {
    expect(resolveSlug(old(entity("atual", "adult")))).toEqual(NOT_FOUND);
    expect(resolveSlug(old(entity("atual", "adult", "archived")))).toEqual(NOT_FOUND);
    expect(resolveSlug(old(entity("atual", "adult", "pending")))).toEqual(NOT_FOUND);
  });

  it("never redirects an adult URL to an entity that is general today", () => {
    expect(resolveSlug({ ...old(entity("atual", "general")), routeScope: "adult" })).toEqual(
      NOT_FOUND,
    );
  });

  it("an entity reclassified from general to adult stops redirecting from its old general URLs", () => {
    const before = resolveSlug(old(entity("atual", "general")));
    const after = resolveSlug(old(entity("atual", "adult")));
    expect(before.kind).toBe("redirect");
    expect(after).toEqual(NOT_FOUND);
  });

  it("an archived entity is gone; other states are not found", () => {
    expect(resolveSlug(old(entity("atual", "general", "archived")))).toEqual({ kind: "gone" });
    for (const status of ["pending", "rejected", "suspended"]) {
      expect(resolveSlug(old(entity("atual", "general", status)))).toEqual(NOT_FOUND);
    }
  });

  it("never redirects to itself or to an invalid slug (no loops, no junk targets)", () => {
    expect(resolveSlug(old(entity("antigo", "general")))).toEqual(NOT_FOUND);
    expect(resolveSlug(old(entity("Slug Inválido", "general")))).toEqual(NOT_FOUND);
    expect(resolveSlug(old(entity("", "general")))).toEqual(NOT_FOUND);
  });

  it("the destination is always a live slug in the route scope: no chains are ever produced", () => {
    const scopes: Scope[] = ["general", "adult"];
    for (const routeScope of scopes) {
      for (const scope of scopes) {
        for (const status of ["published", "archived", "pending", "suspended", "rejected"]) {
          const result = resolveSlug({
            requestedSlug: "antigo",
            routeScope,
            live: null,
            historical: entity("atual", scope, status),
          });
          if (result.kind === "redirect") {
            expect(scope).toBe(routeScope);
            expect(status).toBe("published");
            expect(result.to).toBe("atual");
          }
        }
      }
    }
  });
});

describe("resolveSlug: precedence and invalid input", () => {
  it("a live match wins over a historical one", () => {
    const result = resolveSlug(
      lookup({ live: entity("exemplo", "general"), historical: entity("atual", "general") }),
    );
    expect(result).toEqual({ kind: "found", slug: "exemplo" });
  });

  it("a live entity in the other scope hides a historical match too (no fallthrough leak)", () => {
    const result = resolveSlug(
      lookup({ live: entity("exemplo", "adult"), historical: entity("atual", "general") }),
    );
    expect(result).toEqual(NOT_FOUND);
  });

  it("nothing found is not found", () => {
    expect(resolveSlug(lookup({}))).toEqual(NOT_FOUND);
  });

  it.each(["", "Maiúscula", "com espaço", "-a", "a--b", "a_b", "../x", "a".repeat(81), "%41"])(
    "an invalid requested slug %j is not found even if a lookup claims a match",
    (requestedSlug) => {
      expect(
        resolveSlug(lookup({ requestedSlug, live: entity(requestedSlug, "general") })),
      ).toEqual(NOT_FOUND);
      expect(
        resolveSlug(lookup({ requestedSlug, historical: entity("atual", "general") })),
      ).toEqual(NOT_FOUND);
    },
  );
});
