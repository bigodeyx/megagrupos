import { describe, expect, it } from "vitest";
import { COMMUNITY_STATUSES } from "../../src/db/schema/catalog-values.ts";
import {
  COMMUNITY_TRANSITIONS,
  REPORT_STATUSES,
  REPORT_TRANSITIONS,
  SUBMISSION_STATUSES,
  SUBMISSION_TRANSITIONS,
  allTransitionPairs,
  canTransition,
  isTerminal,
  moderationActionForAgeChange,
  moderationActionForStatusChange,
  type CommunityStatus,
} from "../../src/domain/states.ts";

const pairs = <S extends string>(table: Record<S, readonly S[]>) =>
  Object.entries<readonly string[]>(table)
    .flatMap(([from, targets]) => targets.map((to) => `${from}>${to}`))
    .sort();

describe("transition tables", () => {
  it("cover exactly the status values of the schema", () => {
    expect(Object.keys(COMMUNITY_TRANSITIONS).sort()).toEqual([...COMMUNITY_STATUSES].sort());
    expect(Object.keys(SUBMISSION_TRANSITIONS).sort()).toEqual([...SUBMISSION_STATUSES].sort());
    expect(Object.keys(REPORT_TRANSITIONS).sort()).toEqual([...REPORT_STATUSES].sort());
  });

  it("communities: the approved pairs and nothing else", () => {
    expect(pairs(COMMUNITY_TRANSITIONS)).toEqual(
      [
        "pending>published",
        "pending>rejected",
        "published>suspended",
        "published>archived",
        "suspended>published",
        "suspended>archived",
        "rejected>pending",
        "archived>pending",
      ].sort(),
    );
  });

  it("submissions: only received can move, and every decision is final", () => {
    expect(pairs(SUBMISSION_TRANSITIONS)).toEqual(
      ["received>approved", "received>duplicate", "received>rejected", "received>spam"].sort(),
    );
    for (const status of SUBMISSION_STATUSES.filter((s) => s !== "received")) {
      expect(isTerminal(SUBMISSION_TRANSITIONS, status)).toBe(true);
    }
  });

  it("reports: open, reviewing, and two final outcomes", () => {
    expect(pairs(REPORT_TRANSITIONS)).toEqual(
      [
        "open>actioned",
        "open>dismissed",
        "open>reviewing",
        "reviewing>actioned",
        "reviewing>dismissed",
      ].sort(),
    );
    expect(isTerminal(REPORT_TRANSITIONS, "actioned")).toBe(true);
    expect(isTerminal(REPORT_TRANSITIONS, "dismissed")).toBe(true);
    expect(isTerminal(REPORT_TRANSITIONS, "reviewing")).toBe(false);
  });

  it("have no self-transitions and no unknown targets", () => {
    for (const table of [
      COMMUNITY_TRANSITIONS,
      SUBMISSION_TRANSITIONS,
      REPORT_TRANSITIONS,
    ] as Record<string, readonly string[]>[]) {
      for (const [from, targets] of Object.entries(table)) {
        expect(targets).not.toContain(from);
        for (const to of targets) expect(Object.keys(table)).toContain(to);
        expect(new Set(targets).size).toBe(targets.length);
      }
    }
  });

  it("every community status is reachable from pending, and nothing is a dead end except by design", () => {
    const seen = new Set<string>(["pending"]);
    const queue = ["pending"];
    while (queue.length > 0) {
      for (const next of COMMUNITY_TRANSITIONS[queue.shift() as CommunityStatus]) {
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    expect([...seen].sort()).toEqual([...COMMUNITY_STATUSES].sort());
    for (const status of COMMUNITY_STATUSES)
      expect(isTerminal(COMMUNITY_TRANSITIONS, status)).toBe(false);
  });

  it("a rejected or archived community cannot be published directly", () => {
    expect(canTransition(COMMUNITY_TRANSITIONS, "rejected", "published")).toBe(false);
    expect(canTransition(COMMUNITY_TRANSITIONS, "archived", "published")).toBe(false);
    expect(canTransition(COMMUNITY_TRANSITIONS, "pending", "suspended")).toBe(false);
  });
});

describe("allTransitionPairs", () => {
  it("lists every ordered pair of distinct states once", () => {
    const list = allTransitionPairs(COMMUNITY_TRANSITIONS);
    expect(list).toHaveLength(COMMUNITY_STATUSES.length * (COMMUNITY_STATUSES.length - 1));
    expect(new Set(list.map((p) => `${p.from}>${p.to}`)).size).toBe(list.length);
    expect(list.filter((p) => p.allowed)).toHaveLength(8);
    expect(allTransitionPairs(SUBMISSION_TRANSITIONS).filter((p) => p.allowed)).toHaveLength(4);
    expect(allTransitionPairs(REPORT_TRANSITIONS).filter((p) => p.allowed)).toHaveLength(5);
  });
});

describe("moderation actions required by a change (plan section 14.3)", () => {
  it.each([
    ["pending", "published", "approve"],
    ["pending", "rejected", "reject"],
    ["published", "suspended", "suspend"],
    ["published", "archived", "archive"],
    ["suspended", "archived", "archive"],
    ["suspended", "published", "restore"],
    ["rejected", "pending", "restore"],
    ["archived", "pending", "restore"],
  ] as const)("%s -> %s requires %s", (from, to, action) => {
    expect(moderationActionForStatusChange(from, to)).toBe(action);
  });

  it("every allowed transition has an action, and every disallowed one has none", () => {
    for (const { from, to, allowed } of allTransitionPairs(COMMUNITY_TRANSITIONS)) {
      expect(moderationActionForStatusChange(from, to) !== undefined, `${from}>${to}`).toBe(
        allowed,
      );
    }
  });

  it("an age-rating change needs reclassify_age, no change needs nothing", () => {
    expect(moderationActionForAgeChange("general", "adult")).toBe("reclassify_age");
    expect(moderationActionForAgeChange("adult", "general")).toBe("reclassify_age");
    expect(moderationActionForAgeChange("general", "general")).toBeUndefined();
    expect(moderationActionForAgeChange("adult", "adult")).toBeUndefined();
  });
});
