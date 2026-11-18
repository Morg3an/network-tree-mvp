import { describe, expect, it } from "vitest";
import { displayOpportunityStatus } from "./opportunity-status";

describe("displayOpportunityStatus", () => {
  it('renders the ERPNext "Converted" status as partner-friendly language', () => {
    expect(displayOpportunityStatus("Converted")).toBe("Deal Won");
  });

  it("preserves non-CRM-jargon statuses", () => {
    expect(displayOpportunityStatus("Negotiating")).toBe("Negotiating");
  });
});
