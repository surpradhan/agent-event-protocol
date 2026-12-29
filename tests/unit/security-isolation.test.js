"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("node:stream");

const { safeEqual, parseScopes } = require("../../src/auth");
const { buildTree } = require("../../src/db/backends/_helpers");
const { validateEvent } = require("../../src/validator");
const { createEncoder } = require("../../src/export/formats");
const { toCsvAnalytics } = require("../../src/analytics");
const { summarizePerformance } = require("../../src/performance");
const { SqliteBackend } = require("../../src/db/backends/sqlite");

describe("Track 1 — auth timing & scope parsing", () => {
  it("safeEqual handles matching, differing lengths, and non-strings", () => {
    assert.equal(safeEqual("secret-token-abc", "secret-token-abc"), true);
    assert.equal(safeEqual("short", "much-longer-secret-token"), false);
    assert.equal(safeEqual(null, "secret"), false);
    assert.equal(safeEqual(123, "123"), false);
  });

  it("parseScopes tolerates corrupt JSON and non-arrays", () => {
    assert.deepEqual(parseScopes('["read","write"]'), ["read", "write"]);
    assert.deepEqual(parseScopes("{bad json"), []);
    assert.deepEqual(parseScopes('{"a":1}'), []);
    assert.deepEqual(parseScopes(null), []);
  });
});

describe("Track 1 — buildTree cycle & depth safety", () => {
  it("does not stack overflow on cyclic parent_session_id rows", () => {
    const rows = [
      { session_id: "a", trace_id: "t1", source: "s", parent_session_id: "b", agent_role: "orchestrator", event_count: 1, started_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" },
      { session_id: "b", trace_id: "t1", source: "s", parent_session_id: "a", agent_role: "subagent", event_count: 1, started_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" }
    ];
    const tree = buildTree(rows, "a");
    assert.equal(tree.session.session_id, "a");
    assert.equal(tree.children.length, 1);
    assert.equal(tree.children[0].session.session_id, "b");
    assert.deepEqual(tree.children[0].children, []);
  });
});

describe("Track 1 — SQLite tenant isolation & CTE cycle guards", () => {
  it("blocks cross-tenant session_id hijacking and cross-tenant tree traversal", async () => {
    const backend = new SqliteBackend({ dbPath: ":memory:" });
    await backend.init();
    try {
      const evA = {
        specversion: "0.2.0",
        id: "evt_a1",
        time: "2026-06-01T00:00:00.000Z",
        source: "agent://a",
        type: "task.created",
        session_id: "ses_shared",
        trace_id: "trc_a",
        payload: { task: "a" }
      };
      const r1 = await backend.insertEvent(evA, "tenant-a");
      assert.equal(r1.isDuplicate, false);
      assert.equal(r1.crossTenantSessionConflict, undefined);

      // Tenant B tries to inject an event into tenant A's session_id
      const r2 = await backend.insertEvent({ ...evA, id: "evt_b_hijack", trace_id: "trc_b" }, "tenant-b");
      assert.equal(r2.crossTenantSessionConflict, true);

      // Tenant B inserts a child session pointing at tenant A's session_id
      await backend.insertEvent({
        specversion: "0.2.0",
        id: "evt_b_child",
        time: "2026-06-01T00:00:01.000Z",
        source: "agent://b",
        type: "task.created",
        session_id: "ses_b_child",
        parent_session_id: "ses_shared",
        trace_id: "trc_b",
        payload: { task: "b" }
      }, "tenant-b");

      // Tenant A's tree must NOT include tenant B's child session
      const treeA = await backend.getSessionTree("ses_shared", "tenant-a");
      assert.equal(treeA.session.session_id, "ses_shared");
      assert.equal(treeA.children.length, 0);

      // Also verify cyclic rows do not hang getSessionTree
      await backend.insertEvent({
        specversion: "0.2.0",
        id: "evt_c1",
        time: "2026-06-01T00:00:02.000Z",
        source: "agent://c",
        type: "task.created",
        session_id: "ses_c1",
        parent_session_id: "ses_c2",
        trace_id: "trc_c",
        payload: {}
      }, "tenant-c");
      await backend.insertEvent({
        specversion: "0.2.0",
        id: "evt_c2",
        time: "2026-06-01T00:00:03.000Z",
        source: "agent://c",
        type: "task.created",
        session_id: "ses_c2",
        parent_session_id: "ses_c1",
        trace_id: "trc_c",
        payload: {}
      }, "tenant-c");
      const cycleTree = await backend.getSessionTree("ses_c1", "tenant-c");
      assert.equal(cycleTree.session.session_id, "ses_c1");
      assert.equal(cycleTree.children.length, 1);
      assert.deepEqual(cycleTree.children[0].children, []);
    } finally {
      await backend.close();
    }
  });
});

describe("Track 1 — validator backslash traversal & CSV formula neutralization", () => {
  it("rejects backslash traversal in payload.$schema without throwing", () => {
    const res = validateEvent({
      specversion: "0.2.0",
      id: "evt_trav",
      time: "2026-06-01T00:00:00.000Z",
      source: "agent://test",
      type: "tool.called",
      session_id: "ses_1",
      trace_id: "trc_1",
      payload: { $schema: "..\\..\\package.json" }
    });
    assert.equal(res.valid, true);
    assert.ok(res.errors.some((e) => e.startsWith("[warn]")));
  });

  it("neutralizes formula prefixes in CSV export and writes header on empty stream", async () => {
    const collect = async (records) => {
      const { stream } = createEncoder("csv");
      const src = Readable.from(records);
      src.pipe(stream);
      let out = "";
      for await (const chunk of stream) out += chunk.toString("utf8");
      return out;
    };

    const emptyCsv = await collect([]);
    assert.ok(emptyCsv.startsWith("specversion,id,time,"));

    const formulaCsv = await collect([{
      specversion: "0.2.0",
      id: "evt_1",
      time: "2026-06-01T00:00:00.000Z",
      source: "=CMD|' /C calc'!A0",
      type: "task.created",
      session_id: "ses_1",
      trace_id: "trc_1",
      subject: "@SUM(1+1)",
      payload: { amount: -42 }
    }]);
    assert.ok(formulaCsv.includes("'=CMD|' /C calc'!A0"));
    assert.ok(formulaCsv.includes("'@SUM(1+1)"));

    const analyticsCsv = toCsvAnalytics(
      [{ policy: "+1+1", count: -5 }],
      ["policy", "count"]
    );
    assert.ok(analyticsCsv.includes("'+1+1,-5"));
  });
});

describe("Track 1 — performance tool_name field parity", () => {
  it("groups tool.called -> tool.result ops by payload.tool_name", () => {
    const summary = summarizePerformance([
      {
        id: "evt_1",
        type: "tool.called",
        source: "agent://a",
        session_id: "s1",
        trace_id: "t1",
        time: "2026-06-01T00:00:00.000Z",
        payload: { tool_name: "web_search", arguments: {} }
      },
      {
        id: "evt_2",
        type: "tool.result",
        source: "agent://a",
        session_id: "s1",
        trace_id: "t1",
        causation_id: "evt_1",
        time: "2026-06-01T00:00:00.250Z",
        payload: { output: "ok" }
      }
    ]);
    assert.equal(summary.total_operations, 1);
    assert.equal(summary.by_tool[0].key, "web_search");
    assert.equal(summary.by_tool[0].count, 1);
  });
});
