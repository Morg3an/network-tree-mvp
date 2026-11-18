/**
 * Translates ERPNext pipeline terms into partner-facing language.
 * Keep CRM values intact in storage; only their presentation is adapted here.
 */
export function displayOpportunityStatus(status: string): string {
  return status === "Converted" ? "Deal Won" : status;
}
