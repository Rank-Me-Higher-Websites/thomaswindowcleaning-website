export type LeadPayload = {
  formType: string;
  name: string;
  phone?: string;
  email?: string;
  service?: string;
  message?: string;
  preferredDate?: string;
  notes?: string;
  metadata?: Record<string, unknown>;
};

export async function logLead(_payload: LeadPayload): Promise<void> {
  // Forms now POST the live submission to /api/leads. A second fire-and-forget
  // POST here would create a duplicate lead in the website-leads Worker.
}
