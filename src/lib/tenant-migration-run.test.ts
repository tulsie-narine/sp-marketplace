import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();

vi.mock("@/integrations/supabase/client", () => ({
  supabase: { functions: { invoke: (...args: unknown[]) => invoke(...args) } },
}));

import { runTenantMigration, type SelectedObjects } from "./tenant-migration-api";

const FORBIDDEN =
  "You do not have permission to perform this action. Permissions missing: FeatureAssessment";

const onlyAssessments: SelectedObjects = {
  initiatives: false,
  goals: false,
  notes: false,
  actionItems: false,
  contracts: false,
  assessments: true,
  meetings: false,
  deliverables: false,
  tags: false,
};

const client = (id: string, name: string) => ({
  id,
  name,
  lifecycle: "Active",
  num_hardware_assets: 0,
});

describe("runTenantMigration assessment preflight", () => {
  beforeEach(() => {
    invoke.mockReset();
    invoke.mockImplementation(async (_fn: string, options: { body: { endpoint: string } }) => {
      const { endpoint } = options.body;
      if (endpoint.startsWith("/lifecycle-manager/v1/assessments?")) {
        return {
          data: { upstream_status: 403, errors: [{ detail: FORBIDDEN }] },
          error: null,
        };
      }
      if (endpoint.startsWith("/lifecycle-manager/v1/users?")) {
        return { data: { data: [{ id: "dst-user" }] }, error: null };
      }
      return { data: { data: [] }, error: null };
    });
  });

  it("reports a 403 against each client instead of aborting the run", async () => {
    const result = await runTenantMigration({
      sourceApiKey: "source-key",
      destinationApiKey: "destination-key",
      mappings: [
        {
          srcClientId: "src-1",
          srcClientName: "Acme",
          dstClientId: "dst-1",
          dstClientName: "Acme",
          skip: false,
        },
        {
          srcClientId: "src-2",
          srcClientName: "Skipped Co",
          dstClientId: null,
          dstClientName: null,
          skip: true,
        },
      ],
      selectedObjects: onlyAssessments,
      sourceClients: [client("src-1", "Acme"), client("src-2", "Skipped Co")],
      destinationClients: [client("dst-1", "Acme")],
      primaryDestinationUserId: "dst-user",
      userMap: { byId: {}, byEmail: {} },
      onClientProgress: () => {},
    });

    expect(result.clientSummaries).toHaveLength(1);
    const assessmentErrors = result.errors.filter(
      (entry) => entry.objectType === "Assessments"
    );
    expect(assessmentErrors).toHaveLength(1);
    expect(assessmentErrors[0].clientName).toBe("Acme");
    expect(assessmentErrors[0].errorDetail).toContain("FeatureAssessment");

    // Skipped clients are not read at all, and the failed read is not retried.
    const assessmentReads = invoke.mock.calls.filter(([, options]) =>
      options.body.endpoint.startsWith("/lifecycle-manager/v1/assessments?")
    );
    expect(assessmentReads).toHaveLength(1);
    expect(assessmentReads[0][1].body.endpoint).toContain("src-1");
  });
});
