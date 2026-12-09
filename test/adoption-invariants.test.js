const assert = require("node:assert/strict");
const { test } = require("node:test");
const { active, reviewing, reviewTransition } = require("../utils/adoptionRules");

const actions = ["submit", "withdraw", "screen", "interview", "approve", "reject", "handover"];

// Each edge models one successfully committed transaction for a pet and one applicant.
function commit(state, applicant, action) {
  const previous = state.applications[applicant];
  let pet = state.pet;
  let reservation = state.reservation;
  const applications = [...state.applications];
  if (action === "submit") {
    if (pet !== "available" || active.includes(previous)) return null;
    applications[applicant] = "pending";
  } else if (action === "withdraw") {
    if (!reviewing.includes(previous)) return null;
    applications[applicant] = "cancelled";
  } else {
    const move = reviewTransition(action, previous);
    if (!move) return null;
    if (move.pet === "reserve") {
      if (pet !== "available") return null;
      pet = "reserved";
      reservation = applicant;
    }
    if (move.pet === "release" || move.pet === "handover") {
      if (pet !== "reserved" || reservation !== applicant) return null;
      pet = move.pet === "release" ? "available" : "adopted";
      reservation = null;
    }
    if (move.pet === "handover") {
      for (const [index, status] of applications.entries()) {
        if (reviewing.includes(status)) applications[index] = "rejected";
      }
    }
    applications[applicant] = move.status;
  }
  return { pet, reservation, applications };
}

test("every reachable adoption state preserves reservation ownership and a single terminal handover", (t) => {
  const queue = [{ pet: "available", reservation: null, applications: [null, null, null] }];
  const seen = new Set(queue.map((state) => JSON.stringify(state)));
  const coverage = new Set();
  let edges = 0;
  for (const state of queue) {
    const approved = state.applications.flatMap((status, index) => status === "approved" ? [index] : []);
    assert.deepEqual(approved, state.pet === "reserved" ? [state.reservation] : [], JSON.stringify(state));
    const completed = state.applications.filter((status) => status === "adopted").length;
    assert.equal(completed, state.pet === "adopted" ? 1 : 0, JSON.stringify(state));
    if (state.pet === "adopted") assert(!state.applications.some((status) => active.includes(status)));
    for (const applicant of state.applications.keys()) {
      for (const action of actions) {
        const next = commit(state, applicant, action);
        if (!next) continue;
        assert.notEqual(state.pet, "adopted", "Handover must be terminal for every applicant");
        edges++;
        coverage.add(action);
        const key = JSON.stringify(next);
        if (seen.has(key)) continue;
        seen.add(key);
        queue.push(next);
      }
    }
  }
  assert.deepEqual([...coverage].sort(), [...actions].sort());
  t.diagnostic(`Explored ${seen.size} reachable states and ${edges} valid transitions.`);
});

test("terminal and unknown application stages cannot be reopened by staff actions", () => {
  for (const action of [...actions, "__proto__", "constructor", "toString"]) {
    for (const status of [undefined, "cancelled", "rejected", "adopted", "unknown"]) {
      assert.equal(reviewTransition(action, status), null);
    }
  }
});
