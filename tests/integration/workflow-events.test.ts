import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/db/migrate.ts";
import { COMMUNITY_STATUSES } from "../../src/db/schema/catalog-values.ts";
import {
  COMMUNITY_TRANSITIONS,
  allTransitionPairs,
  moderationActionForAgeChange,
  moderationActionForStatusChange,
} from "../../src/domain/states.ts";
import { createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";
import { createKit, setAge, setStatus } from "./workflow-kit.ts";

// Mandatory moderation events (docs 14.3). One disposable database for the file.
let disposable: DisposableDatabase;
beforeAll(async () => {
  disposable = await createDisposableDatabase();
  await runMigrations(disposable.db);
});
afterAll(async () => {
  await disposable.drop();
});

const kit = createKit(() => disposable.pool, "e");
const { one, tx, community, publishedCommunity, events, pendingCount } = kit;

// No row may wait for its event once a transaction ends (settled rows of finished transactions are inert).
afterEach(async () => {
  expect(await pendingCount()).toBe(0);
});

const REJECT_EVENT =
  "INSERT INTO moderation_events (community_id, action, from_value, to_value) VALUES ($1, 'reject', 'pending', 'rejected')";
const insertEvent =
  "INSERT INTO moderation_events (community_id, action, from_value, to_value) VALUES ($1, $2, $3, $4)";

describe("a change with its event", () => {
  it("commits a status change and its event, leaving nothing waiting", async () => {
    const c = await community();
    expect(
      await tx([
        [setStatus("rejected"), [c.id]],
        [REJECT_EVENT, [c.id]],
      ]),
    ).toBeNull();
    expect(await events(c.id)).toEqual([
      { action: "reject", from_value: "pending", to_value: "rejected" },
    ]);
    expect((await one("SELECT status FROM communities WHERE id = $1", [c.id])).status).toBe(
      "rejected",
    );
  });

  it("accepts every allowed community transition with the mapped action", async () => {
    // pending -> rejected -> pending; published -> suspended -> published -> archived -> pending
    const a = await community();
    expect(
      await tx([
        [setStatus("rejected"), [a.id]],
        [insertEvent, [a.id, "reject", "pending", "rejected"]],
      ]),
    ).toBeNull();
    expect(
      await tx([
        [setStatus("pending"), [a.id]],
        [insertEvent, [a.id, "restore", "rejected", "pending"]],
      ]),
    ).toBeNull();
    const b = await publishedCommunity();
    expect(
      await tx([
        [setStatus("suspended"), [b.id]],
        [insertEvent, [b.id, "suspend", "published", "suspended"]],
      ]),
    ).toBeNull();
    expect(
      await tx([
        [setStatus("published"), [b.id]],
        [insertEvent, [b.id, "restore", "suspended", "published"]],
      ]),
    ).toBeNull();
    expect(
      await tx([
        [setStatus("archived"), [b.id]],
        [insertEvent, [b.id, "archive", "published", "archived"]],
      ]),
    ).toBeNull();
    expect(
      await tx([
        [setStatus("pending"), [b.id]],
        [insertEvent, [b.id, "restore", "archived", "pending"]],
      ]),
    ).toBeNull();
    expect((await events(b.id)).map((e) => e.action)).toEqual([
      "suspend",
      "restore",
      "archive",
      "restore",
    ]);
  });

  it("an UPDATE that does not change the value creates nothing and needs no event", async () => {
    const c = await community();
    expect(await tx([[setStatus("pending"), [c.id]]])).toBeNull();
    expect(await tx([["UPDATE communities SET title = 'Outro' WHERE id = $1", [c.id]]])).toBeNull();
    expect(await events(c.id)).toEqual([]);
  });
});

describe("one real change per kind per transaction", () => {
  it("rejects a second status change in the same transaction, at once", async () => {
    const c = await community();
    const result = await tx([
      [setStatus("rejected"), [c.id]],
      [REJECT_EVENT, [c.id]],
      [setStatus("pending"), [c.id]],
    ]);
    expect(result).toEqual({ code: "23505", constraint: "community_change_pending_one_per_kind" });
    expect((await one("SELECT status FROM communities WHERE id = $1", [c.id])).status).toBe(
      "pending",
    );
  });

  it("rejects a change followed by its reversal (status, even with both events)", async () => {
    const c = await publishedCommunity();
    const result = await tx([
      [setStatus("suspended"), [c.id]],
      [insertEvent, [c.id, "suspend", "published", "suspended"]],
      [setStatus("published"), [c.id]],
      [insertEvent, [c.id, "restore", "suspended", "published"]],
    ]);
    expect(result?.constraint).toBe("community_change_pending_one_per_kind");
    const pendingThenReject = await community();
    expect(
      (
        await tx([
          [setStatus("rejected"), [pendingThenReject.id]],
          [setStatus("pending"), [pendingThenReject.id]],
        ])
      )?.constraint,
    ).toBe("community_change_pending_one_per_kind");
  });

  it("rejects an age-rating change followed by its reversal", async () => {
    const c = await community({ rating: "general", synthetic: true });
    const result = await tx([
      [setAge("adult"), [c.id]],
      [insertEvent, [c.id, "reclassify_age", "general", "adult"]],
      [setAge("general"), [c.id]],
    ]);
    expect(result?.constraint).toBe("community_change_pending_one_per_kind");
  });

  it("accepts a status change and an age-rating change together, each with its own event", async () => {
    const c = await community({ synthetic: true });
    expect(
      await tx([
        [setStatus("rejected"), [c.id]],
        [setAge("adult"), [c.id]],
        [insertEvent, [c.id, "reject", "pending", "rejected"]],
        [insertEvent, [c.id, "reclassify_age", "general", "adult"]],
      ]),
    ).toBeNull();
    expect((await events(c.id)).map((e) => e.action)).toEqual(["reject", "reclassify_age"]);
  });

  it("a status event alone does not cover an age-rating change", async () => {
    const c = await community({ synthetic: true });
    const result = await tx([
      [setStatus("rejected"), [c.id]],
      [setAge("adult"), [c.id]],
      [insertEvent, [c.id, "reject", "pending", "rejected"]],
    ]);
    expect(result).toEqual({ code: "23514", constraint: "communities_change_has_event" });
    expect(await events(c.id)).toEqual([]);
  });
});

describe("events cannot be reused or invented", () => {
  it("refuses a second event for the same change", async () => {
    const c = await community();
    const result = await tx([
      [setStatus("rejected"), [c.id]],
      [REJECT_EVENT, [c.id]],
      [REJECT_EVENT, [c.id]],
    ]);
    expect(result).toEqual({ code: "23514", constraint: "moderation_events_has_pending_change" });
  });

  it("one event cannot cover two changes, even of different communities", async () => {
    const a = await community();
    const b = await community();
    const result = await tx([
      [setStatus("rejected"), [a.id]],
      [setStatus("rejected"), [b.id]],
      [REJECT_EVENT, [a.id]],
    ]);
    expect(result).toEqual({ code: "23514", constraint: "communities_change_has_event" });
    expect(await events(a.id)).toEqual([]);
    expect(await events(b.id)).toEqual([]);
  });

  it("an event for another community is refused", async () => {
    const a = await community();
    const b = await community();
    const result = await tx([
      [setStatus("rejected"), [a.id]],
      [REJECT_EVENT, [b.id]],
    ]);
    expect(result?.constraint).toBe("moderation_events_has_pending_change");
  });

  it.each([
    ["an action outside the map", "suspend", "pending", "rejected"],
    ["another mapped action", "approve", "pending", "rejected"],
    ["a wrong from_value", "reject", "archived", "rejected"],
    ["a wrong to_value", "reject", "pending", "archived"],
    ["a missing from_value", "reject", null, "rejected"],
    ["a missing to_value", "reject", "pending", null],
  ])("refuses %s", async (_label, action, from, to) => {
    const c = await community();
    const result = await tx([
      [setStatus("rejected"), [c.id]],
      [insertEvent, [c.id, action, from, to]],
    ]);
    expect(result).toEqual({ code: "23514", constraint: "moderation_events_matches_change" });
  });

  it("a generic action does not satisfy a change: the commit fails", async () => {
    const c = await community();
    for (const action of ["change_slug", "move_category", "confirm_age_rating"]) {
      const result = await tx([
        [setStatus("rejected"), [c.id]],
        [insertEvent, [c.id, action, "pending", "rejected"]],
      ]);
      expect(result, action).toEqual({ code: "23514", constraint: "communities_change_has_event" });
    }
    expect(await events(c.id)).toEqual([]);
  });

  it("an age event cannot justify a status change, nor the reverse", async () => {
    const c = await community({ synthetic: true });
    expect(
      (
        await tx([
          [setStatus("rejected"), [c.id]],
          [insertEvent, [c.id, "reclassify_age", "pending", "rejected"]],
        ])
      )?.constraint,
    ).toBe("moderation_events_has_pending_change");
    expect(
      (
        await tx([
          [setAge("adult"), [c.id]],
          [insertEvent, [c.id, "reject", "general", "adult"]],
        ])
      )?.constraint,
    ).toBe("moderation_events_has_pending_change");
  });
});

describe("a change without an event, an event without a change", () => {
  it("fails the commit and leaves the old state", async () => {
    const c = await community();
    expect(await tx([[setStatus("rejected"), [c.id]]])).toEqual({
      code: "23514",
      constraint: "communities_change_has_event",
    });
    expect((await one("SELECT status FROM communities WHERE id = $1", [c.id])).status).toBe(
      "pending",
    );
  });

  it("refuses an event when nothing changed", async () => {
    const c = await community();
    expect((await tx([[REJECT_EVENT, [c.id]]]))?.constraint).toBe(
      "moderation_events_has_pending_change",
    );
  });

  it("refuses an event inserted before the UPDATE (the order is part of the contract)", async () => {
    const c = await community();
    const result = await tx([
      [REJECT_EVENT, [c.id]],
      [setStatus("rejected"), [c.id]],
    ]);
    expect(result?.constraint).toBe("moderation_events_has_pending_change");
    expect(await events(c.id)).toEqual([]);
  });

  it("only mapped actions on communities take part: category events and other actions do not", async () => {
    const c = await community();
    const cat = await kit.category();
    expect(
      await tx([
        ["INSERT INTO moderation_events (category_id, action) VALUES ($1, 'approve')", [cat.id]],
      ]),
    ).toBeNull();
    expect(await tx([[insertEvent, [c.id, "change_slug", null, null]]])).toBeNull();
  });
});

describe("the transition table", () => {
  it("rejects a status change the table does not allow, at once", async () => {
    const c = await community();
    const result = await tx([
      ["UPDATE communities SET status = 'suspended' WHERE id = $1", [c.id]],
    ]);
    expect(result).toEqual({ code: "23514", constraint: "communities_status_transition" });
  });

  it("matches the TypeScript table for every ordered pair of states", async () => {
    for (const { from, to, allowed } of allTransitionPairs(COMMUNITY_TRANSITIONS)) {
      const row = await one("SELECT community_status_transition_allowed($1, $2) AS ok", [from, to]);
      expect(row.ok, `${from} -> ${to}`).toBe(allowed);
    }
  });

  it("matches the TypeScript table when real rows are updated (every pair, rolled back)", async () => {
    for (const { from, to, allowed } of allTransitionPairs(COMMUNITY_TRANSITIONS)) {
      const client = await disposable.pool.connect();
      try {
        await client.query("BEGIN");
        const name = kit.unique();
        const inserted = await client.query(
          `INSERT INTO communities (type, slug, title, telegram_username, normalized_telegram_url, is_synthetic, status, published_at, age_rating_reviewed_at)
           VALUES ('group', $1, 'Comunidade de teste', $2, 'https://t.me/' || $2, false, $3,
                   CASE WHEN $3 = 'published' THEN now() END, CASE WHEN $3 = 'published' THEN now() END) RETURNING id`,
          [`com-${name}`, `user_${name}`, from],
        );
        const id = (inserted.rows[0] as { id: unknown }).id;
        let error: { code?: string; constraint?: string } | undefined;
        try {
          await client.query(
            `UPDATE communities SET status = $2,
               published_at = COALESCE(published_at, now()), age_rating_reviewed_at = COALESCE(age_rating_reviewed_at, now())
             WHERE id = $1`,
            [id, to],
          );
        } catch (caught) {
          error = caught as { code?: string; constraint?: string };
        }
        if (allowed) expect(error, `${from} -> ${to}`).toBeUndefined();
        else expect(error?.constraint, `${from} -> ${to}`).toBe("communities_status_transition");
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    }
    expect(COMMUNITY_STATUSES.length).toBe(5);
  });

  it("maps every allowed change to the same action as the TypeScript map", async () => {
    for (const { from, to } of allTransitionPairs(COMMUNITY_TRANSITIONS)) {
      const row = await one("SELECT moderation_action_for_change('status', $1, $2) AS action", [
        from,
        to,
      ]);
      expect(row.action ?? undefined, `${from} -> ${to}`).toBe(
        moderationActionForStatusChange(from, to),
      );
    }
    for (const [from, to] of [
      ["general", "adult"],
      ["adult", "general"],
      ["general", "general"],
    ] as const) {
      const row = await one("SELECT moderation_action_for_change('age_rating', $1, $2) AS action", [
        from,
        to,
      ]);
      expect(row.action ?? undefined).toBe(moderationActionForAgeChange(from, to));
    }
  });
});

describe("rollback and the auxiliary table", () => {
  it("leaves no pending row and no event after ROLLBACK", async () => {
    const c = await community();
    const client = await disposable.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(setStatus("rejected"), [c.id]);
      expect(
        Number(
          (
            await client.query(
              "SELECT count(*)::int AS n FROM community_change_pending WHERE community_id = $1",
              [c.id],
            )
          ).rows[0].n,
        ),
      ).toBe(1);
      await client.query(REJECT_EVENT, [c.id]);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(await kit.pendingRowsFor(c.id)).toBe(0);
    expect(await events(c.id)).toEqual([]);
    expect((await one("SELECT status FROM communities WHERE id = $1", [c.id])).status).toBe(
      "pending",
    );
  });

  it("a rolled-back savepoint takes its pending row with it, so the change can be redone", async () => {
    const c = await community();
    const client = await disposable.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SAVEPOINT s");
      await client.query(setStatus("rejected"), [c.id]);
      await client.query("ROLLBACK TO SAVEPOINT s");
      await client.query(setStatus("rejected"), [c.id]);
      await client.query(REJECT_EVENT, [c.id]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expect((await events(c.id)).length).toBe(1);
  });

  it("an aborted transaction does not poison the next attempt", async () => {
    const c = await community();
    expect((await tx([[setStatus("rejected"), [c.id]]]))?.constraint).toBe(
      "communities_change_has_event",
    );
    expect(
      await tx([
        [setStatus("rejected"), [c.id]],
        [REJECT_EVENT, [c.id]],
      ]),
    ).toBeNull();
  });

  it("cannot be written by a client: only the triggers maintain it", async () => {
    const c = await community();
    const write = (sql: string, params: unknown[] = []) =>
      kit.outcome(disposable.pool.query(sql, params));
    expect(
      (
        await write(
          "INSERT INTO community_change_pending (community_id, kind, from_value, to_value, matched) VALUES ($1, 'status', 'pending', 'rejected', true)",
          [c.id],
        )
      )?.constraint,
    ).toBe("community_change_pending_trigger_only");
    const client = await disposable.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(setStatus("rejected"), [c.id]);
      const direct = await kit.outcome(
        client.query("UPDATE community_change_pending SET matched = true WHERE community_id = $1", [
          c.id,
        ]),
      );
      expect(direct?.constraint).toBe("community_change_pending_trigger_only");
      await client.query("ROLLBACK");
      await client.query("BEGIN");
      await client.query(setStatus("rejected"), [c.id]);
      const removed = await kit.outcome(
        client.query("DELETE FROM community_change_pending WHERE community_id = $1", [c.id]),
      );
      expect(removed?.constraint).toBe("community_change_pending_trigger_only");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("SET CONSTRAINTS ALL IMMEDIATE cannot be used to skip the event: it fails safely", async () => {
    const c = await community();
    const result = await tx([
      ["SET CONSTRAINTS ALL IMMEDIATE"],
      [setStatus("rejected"), [c.id]],
      [REJECT_EVENT, [c.id]],
    ]);
    expect(result?.code).toBe("23514");
    expect((await one("SELECT status FROM communities WHERE id = $1", [c.id])).status).toBe(
      "pending",
    );
    expect(
      await tx([
        ["SET CONSTRAINTS ALL DEFERRED"],
        [setStatus("rejected"), [c.id]],
        [REJECT_EVENT, [c.id]],
      ]),
    ).toBeNull();
  });
});

describe("SET CONSTRAINTS cannot exhaust the once-per-transaction guard (PR 11 review)", () => {
  const toggle: [string][] = [["SET CONSTRAINTS ALL IMMEDIATE"], ["SET CONSTRAINTS ALL DEFERRED"]];

  it("refuses a second status change after IMMEDIATE then DEFERRED, even with its event", async () => {
    const c = await community();
    const result = await tx([
      [setStatus("rejected"), [c.id]],
      [REJECT_EVENT, [c.id]],
      ...toggle,
      [setStatus("pending"), [c.id]],
      [insertEvent, [c.id, "restore", "rejected", "pending"]],
    ]);
    expect(result).toEqual({ code: "23505", constraint: "community_change_pending_one_per_kind" });
    expect(await events(c.id)).toEqual([]);
    expect((await one("SELECT status FROM communities WHERE id = $1", [c.id])).status).toBe(
      "pending",
    );
  });

  it("refuses the reversal of a published community after toggling, and leaves it published", async () => {
    const c = await publishedCommunity();
    const result = await tx([
      [setStatus("suspended"), [c.id]],
      [insertEvent, [c.id, "suspend", "published", "suspended"]],
      ["SET CONSTRAINTS ALL IMMEDIATE"],
      ["SET CONSTRAINTS ALL DEFERRED"],
      [setStatus("published"), [c.id]],
    ]);
    expect(result?.constraint).toBe("community_change_pending_one_per_kind");
    expect((await one("SELECT status FROM communities WHERE id = $1", [c.id])).status).toBe(
      "published",
    );
    expect(await events(c.id)).toEqual([]);
  });

  it("refuses a second age-rating change after toggling", async () => {
    const c = await community({ synthetic: true });
    const result = await tx([
      [setAge("adult"), [c.id]],
      [insertEvent, [c.id, "reclassify_age", "general", "adult"]],
      ...toggle,
      [setAge("general"), [c.id]],
      [insertEvent, [c.id, "reclassify_age", "adult", "general"]],
    ]);
    expect(result?.constraint).toBe("community_change_pending_one_per_kind");
  });

  it("repeated toggling and a status change beside an age change: one of each, never two", async () => {
    const c = await community({ synthetic: true });
    expect(
      await tx([
        [setStatus("rejected"), [c.id]],
        [REJECT_EVENT, [c.id]],
        ...toggle,
        [setAge("adult"), [c.id]],
        [insertEvent, [c.id, "reclassify_age", "general", "adult"]],
        ...toggle,
        ...toggle,
      ]),
    ).toBeNull();
    const again = await community({ synthetic: true });
    const result = await tx([
      [setStatus("rejected"), [again.id]],
      [REJECT_EVENT, [again.id]],
      ...toggle,
      [setAge("adult"), [again.id]],
      [insertEvent, [again.id, "reclassify_age", "general", "adult"]],
      ...toggle,
      [setStatus("pending"), [again.id]],
    ]);
    expect(result?.constraint).toBe("community_change_pending_one_per_kind");
  });

  it("the toggle does not weaken the event check: an unmatched change still fails", async () => {
    const c = await community();
    expect(
      (await tx([[setStatus("rejected"), [c.id]], ["SET CONSTRAINTS ALL IMMEDIATE"]]))?.constraint,
    ).toBe("communities_change_has_event");
    expect(
      (
        await tx([
          [setStatus("rejected"), [c.id]],
          ["SET CONSTRAINTS ALL IMMEDIATE"],
          [REJECT_EVENT, [c.id]],
        ])
      )?.constraint,
    ).toBe("communities_change_has_event");
    expect(
      (
        await tx([
          ["SET CONSTRAINTS ALL IMMEDIATE"],
          [setStatus("rejected"), [c.id]],
          [REJECT_EVENT, [c.id]],
        ])
      )?.constraint,
    ).toBe("communities_change_has_event");
    expect((await one("SELECT status FROM communities WHERE id = $1", [c.id])).status).toBe(
      "pending",
    );
    expect(await events(c.id)).toEqual([]);
  });

  it("naming the constraint trigger directly is just as safe as ALL", async () => {
    const c = await community();
    const result = await tx([
      [setStatus("rejected"), [c.id]],
      [REJECT_EVENT, [c.id]],
      ["SET CONSTRAINTS community_change_pending_settle IMMEDIATE"],
      ["SET CONSTRAINTS community_change_pending_settle DEFERRED"],
      [setStatus("pending"), [c.id]],
    ]);
    expect(result?.constraint).toBe("community_change_pending_one_per_kind");
  });

  it("a client cannot remove the settled row of its own transaction", async () => {
    const c = await community();
    const client = await disposable.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(setStatus("rejected"), [c.id]);
      await client.query(REJECT_EVENT, [c.id]);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      const removal = await kit.outcome(
        client.query("DELETE FROM community_change_pending WHERE community_id = $1", [c.id]),
      );
      expect(removal?.constraint).toBe("community_change_pending_trigger_only");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("rollback after toggling undoes everything, and a savepoint rollback frees the guard", async () => {
    const c = await community();
    const client = await disposable.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(setStatus("rejected"), [c.id]);
      await client.query(REJECT_EVENT, [c.id]);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      await client.query("SET CONSTRAINTS ALL DEFERRED");
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(await kit.pendingRowsFor(c.id)).toBe(0);
    expect(await events(c.id)).toEqual([]);
    const savepoint = await disposable.pool.connect();
    try {
      await savepoint.query("BEGIN");
      await savepoint.query("SAVEPOINT s");
      await savepoint.query(setStatus("rejected"), [c.id]);
      await savepoint.query(REJECT_EVENT, [c.id]);
      await savepoint.query("SET CONSTRAINTS ALL IMMEDIATE");
      await savepoint.query("SET CONSTRAINTS ALL DEFERRED");
      await savepoint.query("ROLLBACK TO SAVEPOINT s");
      await savepoint.query(setStatus("rejected"), [c.id]);
      await savepoint.query(REJECT_EVENT, [c.id]);
      await savepoint.query("COMMIT");
    } finally {
      savepoint.release();
    }
    expect(await events(c.id)).toHaveLength(1);
  });

  it("a settled row of a finished transaction is inert: no new event can use it", async () => {
    const c = await community();
    expect(
      await tx([
        [setStatus("rejected"), [c.id]],
        [REJECT_EVENT, [c.id]],
      ]),
    ).toBeNull();
    expect(await kit.pendingRowsFor(c.id)).toBe(1);
    expect((await tx([[REJECT_EVENT, [c.id]]]))?.constraint).toBe(
      "moderation_events_has_pending_change",
    );
    expect((await tx([[insertEvent, [c.id, "restore", "rejected", "pending"]]]))?.constraint).toBe(
      "moderation_events_has_pending_change",
    );
  });

  it("the next transaction replaces the old row, so rows never accumulate", async () => {
    const c = await community();
    for (let round = 0; round < 3; round++) {
      expect(
        await tx([
          [setStatus("rejected"), [c.id]],
          [REJECT_EVENT, [c.id]],
        ]),
      ).toBeNull();
      expect(
        await tx([
          [setStatus("pending"), [c.id]],
          [insertEvent, [c.id, "restore", "rejected", "pending"]],
        ]),
      ).toBeNull();
    }
    expect(await kit.pendingRowsFor(c.id)).toBe(1);
    expect(await events(c.id)).toHaveLength(6);
  });

  it("races with toggling in the middle: still exactly one winner and one event", async () => {
    for (let round = 1; round <= 10; round++) {
      const c = await community();
      const attempt = () =>
        tx([[setStatus("rejected"), [c.id]], [REJECT_EVENT, [c.id]], ...toggle]);
      const results = await Promise.all([attempt(), attempt()]);
      expect(
        results.filter((r) => r === null),
        `round ${round}`,
      ).toHaveLength(1);
      expect(await events(c.id), `round ${round}`).toHaveLength(1);
    }
  });

  it("the transaction id stamp is set by the database and cannot be forged", async () => {
    const c = await community();
    const client = await disposable.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(setStatus("rejected"), [c.id]);
      const row = (
        await client.query(
          "SELECT txid::text AS txid, txid = txid_current() AS mine FROM community_change_pending WHERE community_id = $1",
          [c.id],
        )
      ).rows[0];
      expect(row.mine).toBe(true);
      const forged = await kit.outcome(
        client.query("UPDATE community_change_pending SET txid = 1 WHERE community_id = $1", [
          c.id,
        ]),
      );
      expect(forged?.constraint).toBe("community_change_pending_trigger_only");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});

describe("concurrency on real connections", () => {
  it("same community, same destination: the loser's UPDATE is a no-op and its event is refused", async () => {
    const c = await community();
    const first = await kit.open();
    const second = await kit.open();
    try {
      await first.client.query(setStatus("rejected"), [c.id]);
      const blocked = kit.start(second, setStatus("rejected"), [c.id]);
      await kit.waitUntilBlocked(second.pid);
      await first.client.query(REJECT_EVENT, [c.id]);
      await first.client.query("COMMIT");
      expect(await blocked).toBeNull(); // re-evaluated on the committed row: nothing to change
      const lateEvent = await kit.start(second, REJECT_EVENT, [c.id]);
      expect(lateEvent?.constraint).toBe("moderation_events_has_pending_change");
    } finally {
      await kit.close(first, second);
    }
    expect(await events(c.id)).toHaveLength(1);
  });

  it("same community, different destinations: the loser's event does not match", async () => {
    const c = await publishedCommunity();
    const first = await kit.open();
    const second = await kit.open();
    try {
      await first.client.query(setStatus("suspended"), [c.id]);
      const blocked = kit.start(second, setStatus("archived"), [c.id]);
      await kit.waitUntilBlocked(second.pid);
      await first.client.query(insertEvent, [c.id, "suspend", "published", "suspended"]);
      await first.client.query("COMMIT");
      expect(await blocked).toBeNull(); // suspended -> archived is valid from the new state
      const stale = await kit.start(second, insertEvent, [
        c.id,
        "archive",
        "published",
        "archived",
      ]);
      expect(stale?.constraint).toBe("moderation_events_matches_change");
      const commit = await kit.start(second, "COMMIT");
      expect(commit).toBeNull(); // rolled back by the failed statement: nothing was applied
    } finally {
      await kit.close(first, second);
    }
    expect(await events(c.id)).toEqual([
      { action: "suspend", from_value: "published", to_value: "suspended" },
    ]);
    expect((await one("SELECT status FROM communities WHERE id = $1", [c.id])).status).toBe(
      "suspended",
    );
  });

  it("different communities do not interfere", async () => {
    const a = await community();
    const b = await community();
    const [x, y] = await Promise.all([
      tx([
        [setStatus("rejected"), [a.id]],
        [REJECT_EVENT, [a.id]],
      ]),
      tx([
        [setStatus("rejected"), [b.id]],
        [REJECT_EVENT, [b.id]],
      ]),
    ]);
    expect([x, y]).toEqual([null, null]);
  });

  it("15 direct races over the same transition: always exactly one winner and one event", async () => {
    for (let round = 1; round <= 15; round++) {
      const c = await community();
      const results = await Promise.all([
        tx([
          [setStatus("rejected"), [c.id]],
          [REJECT_EVENT, [c.id]],
        ]),
        tx([
          [setStatus("rejected"), [c.id]],
          [REJECT_EVENT, [c.id]],
        ]),
      ]);
      expect(
        results.filter((r) => r === null),
        `round ${round}`,
      ).toHaveLength(1);
      const loser = results.find((r) => r !== null);
      expect(loser?.code, `round ${round}`).toBe("23514");
      expect(await events(c.id), `round ${round}`).toHaveLength(1);
    }
  });

  it("REPEATABLE READ: the concurrent loser gets a serialization failure (40001)", async () => {
    const c = await community();
    const first = await kit.open();
    const second = await kit.open("REPEATABLE READ");
    try {
      await second.client.query("SELECT 1"); // takes the snapshot before the other commit
      await first.client.query(setStatus("rejected"), [c.id]);
      await first.client.query(REJECT_EVENT, [c.id]);
      const blocked = kit.start(second, setStatus("rejected"), [c.id]);
      await kit.waitUntilBlocked(second.pid);
      await first.client.query("COMMIT");
      expect((await blocked)?.code).toBe("40001");
    } finally {
      await kit.close(first, second);
    }
    expect(await events(c.id)).toHaveLength(1);
  });
});

describe("structure", () => {
  it("has every new trigger present and enabled, and the pending settle trigger deferred", async () => {
    const result = await disposable.pool.query<{ tgname: string; tgenabled: string }>(
      "SELECT tgname, tgenabled FROM pg_trigger WHERE NOT tgisinternal",
    );
    const enabled = Object.fromEntries(result.rows.map((row) => [row.tgname, row.tgenabled]));
    for (const name of [
      "communities_track_changes",
      "community_change_pending_guard",
      "community_change_pending_settle",
      "moderation_events_consume_change",
      "reports_born_open",
      "reports_guard_update",
      "reports_set_updated_at",
      "submission_categories_guard",
      "submissions_born_received",
      "submissions_guard_update",
      "submissions_set_updated_at",
      "verification_logs_append_only",
      "verification_logs_check_date",
      "verification_logs_no_truncate",
      "verification_logs_sync_community",
    ]) {
      expect(enabled[name], name).toBe("O");
    }
    const settle = await one(
      "SELECT tgdeferrable, tginitdeferred FROM pg_trigger WHERE tgname = 'community_change_pending_settle'",
    );
    expect(settle).toEqual({ tgdeferrable: true, tginitdeferred: true });
  });

  it("every public function has a fixed search_path", async () => {
    const result = await disposable.pool.query<{ proname: string; proconfig: string[] | null }>(
      `SELECT p.proname, p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.prokind = 'f'
         AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')`,
    );
    expect(result.rows.length).toBeGreaterThanOrEqual(25);
    for (const row of result.rows) {
      expect(
        row.proconfig?.some((entry) => entry.startsWith("search_path=")),
        row.proname,
      ).toBe(true);
    }
  });
});
