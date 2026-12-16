import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();

vi.mock("@/integrations/supabase/client", () => ({
  supabase: { functions: { invoke: (...args: unknown[]) => invoke(...args) } },
}));

import {
  createMigrationLedger,
  mapAssessmentAnswers,
  resolveAssessmentEvaluateAt,
  runTenantMigration,
  type SelectedObjects,
} from "./tenant-migration-api";

const criteria = (prefix: string, selectedIndex: number | null) =>
  ["Satisfactory", "NeedsAttention", "AtRisk"].map((label, i) => ({
    assessment_criterion_id: `${prefix}-c${i}`,
    assessment_template_criterion_id: `${prefix}-tc${i}`,
    label_enum: label,
    description: label,
    is_selected: selectedIndex === i,
  }));

const assessmentWith = (
  prefix: string,
  selected: (number | null)[],
  extra: Record<string, unknown> = {}
) => ({
  title: "Site Assessment",
  ...extra,
  category_list: [
    {
      title: "Network",
      question_list: selected.map((sel, q) => ({
        assessment_question_id: `${prefix}-q${q}`,
        assessment_template_question_id: `${prefix}-tq${q}`,
        title: `Question ${q}`,
        criteria_list: criteria(`${prefix}-q${q}`, sel),
      })),
    },
  ],
});

describe("resolveAssessmentEvaluateAt", () => {
  it("prefers the source evaluated_at over updated/now", () => {
    expect(
      resolveAssessmentEvaluateAt({
        evaluated_at: "2026-09-10T12:00:00Z",
        record_updated_at: "2026-12-14T19:26:00Z",
      })
    ).toBe("2026-09-10T12:00:00Z");
  });
});

describe("mapAssessmentAnswers", () => {
  it("maps answers across tenants whose template ids differ", () => {
    const source = assessmentWith("src", [0, 2, null]);
    const destination = assessmentWith("dst", [null, null, null]);
    const mapping = mapAssessmentAnswers(source, destination);
    expect(mapping.selectedCount).toBe(2);
    expect(mapping.unmapped).toEqual([]);
    expect(mapping.evaluations).toEqual([
      { question_id: "dst-q0", selected_criteria_id: "dst-q0-c0" },
      { question_id: "dst-q1", selected_criteria_id: "dst-q1-c2" },
    ]);
  });

  it("reports answers that have no destination question", () => {
    const mapping = mapAssessmentAnswers(
      assessmentWith("src", [0, 1]),
      assessmentWith("dst", [null])
    );
    expect(mapping.evaluations).toHaveLength(1);
    expect(mapping.unmapped).toHaveLength(1);
  });
});

describe("migration ledger", () => {
  it("remembers migrated records per destination client", () => {
    const store: Record<string, string> = {};
    const storage = {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => {
        store[k] = v;
      },
    };
    const ledger = createMigrationLedger("fp", storage);
    ledger.set("notes", "n1", "dst-1", "new-1");
    expect(ledger.get("notes", "n1", "dst-1")).toBe("new-1");
    expect(ledger.get("notes", "n1", "dst-2")).toBeUndefined();
    expect(createMigrationLedger("other", storage).get("notes", "n1", "dst-1")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// End-to-end run against a stateful fake API
// ---------------------------------------------------------------------------

const selection = (overrides: Partial<SelectedObjects>): SelectedObjects => ({
  initiatives: false,
  goals: false,
  notes: false,
  actionItems: false,
  contracts: false,
  assessments: false,
  meetings: false,
  deliverables: false,
  tags: false,
  ...overrides,
});

const client = (id: string, name: string) => ({
  id,
  name,
  lifecycle: "Active",
  num_hardware_assets: 0,
});

function buildFakeApi() {
  const calls: { key: string; method: string; endpoint: string; body: any }[] = [];
  const state = {
    destAssessments: [] as Record<string, any>[],
    destNotes: [] as Record<string, any>[],
    destTags: ["t-dst-09"] as string[],
    destTeam: [] as { email: string; role_id: string | null }[],
    existingDestTag: "t-dst-keep",
  };
  state.destTags.push(state.existingDestTag);
  const destTemplate = assessmentWith("tpl", [null, null]);

  const handle = (key: string, method: string, endpoint: string, body: any) => {
    const isSrc = key === "source-key";
    const path = endpoint.split("?")[0];
    if (path === "/lifecycle-manager/v1/users")
      return { data: [{ id: "dst-jim", email: "jim@omega.test" }] };
    if (path === "/lifecycle-manager/v1/assessment-templates" && method === "GET")
      return { data: [{ assessment_template_id: isSrc ? "s-tpl" : "d-tpl", title: "Site Assessment", question_count: 2 }] };
    if (path.startsWith("/lifecycle-manager/v1/assessment-templates/"))
      return { assessment_template: { title: "Site Assessment", categories: [{ title: "Network", questions: [{ title: "Q" }, { title: "Q2" }] }] } };
    if (path === "/lifecycle-manager/v1/assessments" && method === "GET" && isSrc)
      return { data: [{ id: "src-a1" }] };
    if (path === "/lifecycle-manager/v1/assessments/src-a1")
      return {
        assessment: {
          ...assessmentWith("src", [0, 2], {
            id: "src-a1",
            assessment_template_id: "s-tpl",
            evaluated_at: "2026-09-10T12:00:00Z",
            record_updated_at: "2026-12-14T19:26:00Z",
            evaluate_user_id: "src-user",
          }),
        },
      };
    if (path === "/lifecycle-manager/v1/assessments" && method === "GET")
      return { data: state.destAssessments.map((a) => ({ id: a.id, title: a.title, assessment_template_id: "d-tpl" })) };
    if (path === "/lifecycle-manager/v1/assessments" && method === "POST") {
      const created = { ...assessmentWith(`dst${state.destAssessments.length}`, [null, null]), id: `dst-a${state.destAssessments.length + 1}`, evaluate_at: body.evaluate_at };
      state.destAssessments.push(created);
      return { id: created.id };
    }
    const evalMatch = path.match(/^\/lifecycle-manager\/v1\/assessments\/(dst-a\d+)(\/evaluate)?$/);
    if (evalMatch) {
      const target = state.destAssessments.find((a) => a.id === evalMatch[1])!;
      if (evalMatch[2] && method === "PUT") {
        for (const e of body.question_evaluations) {
          for (const q of target.category_list[0].question_list) {
            if (q.assessment_question_id === e.question_id)
              for (const c of q.criteria_list) c.is_selected = c.assessment_criterion_id === e.selected_criteria_id;
          }
        }
        return {};
      }
      return { assessment: target };
    }
    if (path === "/app/v1/tags") return { data: [{ tag_id: "t-dst-09", name: "09-Sep TA", domains: ["Client"] }] };
    if (path === "/app/v1/account-team/roles")
      return { data: [{ account_team_member_role_id: "role-tam", role_label: "Technical Account Manager", is_primary: false }] };
    if (path === "/app/v1/clients/src-1")
      return {
        client: {
          tags: [{ tag_id: "t-src-09", name: "09-Sep TA", domains: ["Client"] }],
          account_team_members: [{ email: "jim@peake.test", role: "Technical Account Manager", is_active: true }],
        },
      };
    if (path === "/app/v1/clients/tags" && method === "PATCH") {
      for (const id of body.tag_ids) if (!state.destTags.includes(id)) state.destTags.push(id);
      return {};
    }
    if (path === "/app/v1/clients/account-team" && method === "PUT") {
      for (const m of body.members) state.destTeam.push({ email: "jim@omega.test", role_id: m.account_team_member_role_id ?? null });
      return {};
    }
    if (path === "/app/v1/clients/dst-1")
      return {
        client: {
          tags: state.destTags.map((id) => ({ tag_id: id, name: id === "t-dst-09" ? "09-Sep TA" : "Existing" })),
          account_team_members: state.destTeam.map((m) => ({ email: m.email, role: "Technical Account Manager" })),
        },
      };
    return { data: [] };
  };

  invoke.mockImplementation(async (_fn: string, options: any) => {
    const { endpoint, method, body } = options.body;
    const key = options.headers["x-scalepad-api-key"];
    calls.push({ key, method, endpoint, body });
    return { data: handle(key, method, endpoint, body), error: null };
  });
  return { calls, state };
}

const runParams = (selectedObjects: SelectedObjects) => ({
  sourceApiKey: "source-key",
  destinationApiKey: "destination-key",
  mappings: [{ srcClientId: "src-1", srcClientName: "Eyre", dstClientId: "dst-1", dstClientName: "Eyre", skip: false }],
  selectedObjects,
  sourceClients: [client("src-1", "Eyre")],
  destinationClients: [client("dst-1", "Eyre")],
  primaryDestinationUserId: "dst-jim",
  userMap: { byId: { "src-user": "dst-jim" }, byEmail: { "jim@peake.test": "dst-jim" } },
  onClientProgress: () => {},
});

describe("runTenantMigration fixes", () => {
  beforeEach(() => {
    invoke.mockReset();
    window.localStorage.clear();
  });

  it("keeps the source date, replays answers across template ids and does not duplicate on retry", async () => {
    const api = buildFakeApi();
    const params = runParams(selection({ assessments: true }));

    const first = await runTenantMigration(params);
    expect(first.totalFailures).toBe(0);
    expect(api.state.destAssessments).toHaveLength(1);
    const dest = api.state.destAssessments[0];
    expect(dest.evaluate_at).toBe("2026-09-10T12:00:00Z");
    const selectedIds = dest.category_list[0].question_list.map(
      (q: any) => q.criteria_list.find((c: any) => c.is_selected)?.assessment_criterion_id
    );
    expect(selectedIds).toEqual([`${dest.category_list[0].question_list[0].assessment_question_id}-c0`, `${dest.category_list[0].question_list[1].assessment_question_id}-c2`]);

    const second = await runTenantMigration(params);
    expect(api.state.destAssessments).toHaveLength(1);
    expect(second.totalSkipped).toBe(1);
    expect(second.totalFailures).toBe(0);
  });

  it("reuses a pre-existing unanswered destination assessment instead of duplicating it", async () => {
    const api = buildFakeApi();
    api.state.destAssessments.push({ ...assessmentWith("old", [null, null]), id: "dst-a1" });
    const result = await runTenantMigration(runParams(selection({ assessments: true })));
    expect(api.state.destAssessments).toHaveLength(1);
    expect(result.totalFailures).toBe(0);
    expect(result.errors.some((e) => e.errorDetail.includes("reused"))).toBe(true);
    const answered = api.state.destAssessments[0].category_list[0].question_list.filter((q: any) =>
      q.criteria_list.some((c: any) => c.is_selected)
    );
    expect(answered).toHaveLength(2);
  });

  it("applies client tags and team role additively and preserves existing assignments", async () => {
    const api = buildFakeApi();
    const result = await runTenantMigration(runParams(selection({ tags: true })));
    expect(result.totalFailures).toBe(0);
    expect(api.state.destTags).toEqual(expect.arrayContaining(["t-dst-09", "t-dst-keep"]));
    expect(api.state.destTeam).toEqual([{ email: "jim@omega.test", role_id: "role-tam" }]);
    const tagCall = api.calls.find((c) => c.endpoint === "/app/v1/clients/tags");
    expect(tagCall?.body).toEqual({ client_ids: ["dst-1"], tag_ids: ["t-dst-09"], operation: "Add" });
  });
});
