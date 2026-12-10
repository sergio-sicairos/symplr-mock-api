import { NextRequest, NextResponse } from "next/server";
import { db, resetDb } from "@/lib/db";

export const dynamic = "force-dynamic";

// Stateless MCP server (Streamable HTTP transport, JSON responses) over synthetic symplr data.
// Auth: x-api-key header, Authorization: Bearer <key>, or ?key=<key> in the URL.

type Result = { ok: boolean; [k: string]: unknown };
const fail = (code: string, message: string, extra: Record<string, unknown> = {}): Result => ({ ok: false, error: { code, message }, ...extra });
const lc = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "");
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const now = () => new Date().toISOString();
const ki = (id: string | null) => (id ? db().known_issues.find((k) => k.id === id) ?? null : null);

// ---------- accounts and users ----------
function lookupOrganization(a: any): Result {
  const domain = lc(a.domain) || (a.email ? lc(a.email).split("@")[1] : "");
  const name = lc(a.name), id = str(a.id);
  const org = db().organizations.find((o) => (id && o.id === id) || (domain && o.domain === domain) || (name && o.name.toLowerCase().includes(name)));
  if (!org) return fail("ORG_NOT_FOUND", "No customer organization matches that email, domain, id, or name. If the person is a vendor rep, use lookup_vendor_rep.");
  const days_to_renewal = Math.round((new Date(org.contract_renewal_date).getTime() - Date.now()) / 86400000);
  const products_at_seat_cap = org.licenses.filter((l) => l.seats_used >= l.seats_purchased).map((l) => l.product);
  return { ok: true, organization: { ...org, days_to_renewal, products_at_seat_cap } };
}
function lookupUser(a: any): Result {
  const email = lc(a.email);
  if (!email) return fail("MISSING_EMAIL", "email is required.");
  const user = db().users.find((u) => u.email === email);
  if (!user) return fail("USER_NOT_FOUND", `No symplr customer user with email ${email}. If this is a vendor rep, use lookup_vendor_rep.`);
  const org = db().organizations.find((o) => o.id === user.org_id);
  return { ok: true, user, organization: org ? { id: org.id, name: org.name, support_plan: org.support_plan } : null };
}
function unlockUser(a: any): Result {
  const email = lc(a.email);
  const user = db().users.find((u) => u.email === email);
  if (!user) return fail("USER_NOT_FOUND", `No symplr customer user with email ${email}.`);
  if (user.status === "deactivated") return fail("USER_DEACTIVATED", "Account is deactivated. Only the customer's Org Admin can reactivate it.");
  if (user.sso_enabled) return fail("SSO_MANAGED", "User signs in with SSO. Lockouts are managed by the customer's identity provider.");
  if (user.status !== "locked") return { ok: true, changed: false, message: `Account is already ${user.status}.`, user };
  user.status = "active"; user.failed_login_attempts = 0;
  return { ok: true, changed: true, message: "Account unlocked. User can sign in now.", user };
}
function sendPasswordReset(a: any): Result {
  const email = lc(a.email);
  if (db().vendor_reps.some((v) => v.email === email))
    return fail("POLICY_PHONE_OR_CHAT_ONLY", "symplr Access vendor password resets cannot be done over email support. The rep must use 'Forgot your password' on the login screen, or call support or use live chat for a verified reset. See KI-402.");
  const user = db().users.find((u) => u.email === email);
  if (!user) return fail("USER_NOT_FOUND", `No symplr user with email ${email}.`);
  if (user.sso_enabled) return fail("SSO_MANAGED", "User signs in with SSO. Password resets go through the customer's identity provider.");
  if (user.status === "deactivated") return fail("USER_DEACTIVATED", "Account is deactivated.");
  return { ok: true, message: `Password reset link sent to ${email}. Link expires in 30 minutes.` };
}

// ---------- integrations and interfaces ----------
function listIntegrations(a: any): Result {
  const orgId = str(a.org_id);
  if (!orgId) return fail("MISSING_ORG_ID", "org_id is required.");
  let list = db().integrations.filter((i) => i.org_id === orgId);
  if (a.status) list = list.filter((i) => i.status === a.status);
  const unhealthy = list.filter((i) => i.status !== "healthy").length;
  return { ok: true, summary: unhealthy ? `${unhealthy} integration(s) need attention.` : "All integrations healthy.", integrations: list };
}
function resyncIntegration(a: any): Result {
  const integ = db().integrations.find((i) => i.id === str(a.integration_id));
  if (!integ) return fail("INTEGRATION_NOT_FOUND", `No integration ${a.integration_id}.`);
  if (integ.status === "healthy") return { ok: true, changed: false, message: "Integration is healthy. No resync needed.", integration: integ };
  if (integ.status === "halted") return fail("INTERFACE_HALTED", "Resync cannot run while the interface is halted on a bad message. Use list_interface_queue, quarantine the blocking message, then restart_interface.", { integration: integ });
  if (integ.error_code === "AUTH_TOKEN_EXPIRED" && integ.credential_owner === "customer")
    return fail("CUSTOMER_REAUTH_REQUIRED", "Resync failed: the customer-owned credential is expired. The customer must re-authorize. symplr cannot fix this.", { requires_customer_action: true, integration: integ });
  if (integ.error_code === "AUTH_TOKEN_EXPIRED")
    return fail("TOKEN_EXPIRED", "Resync failed: the symplr-managed API token is expired. Run rotate_integration_token first.", { integration: integ });
  const cleared = integ.records_pending;
  Object.assign(integ, { status: "healthy", error_code: null, error_message: null, records_pending: 0, last_successful_sync_at: now() });
  return { ok: true, changed: true, message: `Resync succeeded. ${cleared} queued record(s) delivered.`, integration: integ };
}
function rotateIntegrationToken(a: any): Result {
  const integ = db().integrations.find((i) => i.id === str(a.integration_id));
  if (!integ) return fail("INTEGRATION_NOT_FOUND", `No integration ${a.integration_id}.`);
  if (integ.credential_owner === "customer") return fail("CUSTOMER_OWNED_CREDENTIAL", "This credential belongs to the customer. They must update it in their system and re-authorize.");
  if (integ.error_code !== "AUTH_TOKEN_EXPIRED") return { ok: true, changed: false, message: "Token is not expired. No rotation needed.", integration: integ };
  const cleared = integ.records_pending;
  Object.assign(integ, { status: "healthy", error_code: null, error_message: null, records_pending: 0, last_successful_sync_at: now(), token_expires_at: new Date(Date.now() + 365 * 86400000).toISOString() });
  return { ok: true, changed: true, message: `Token rotated and re-issued. Integration job re-ran: ${cleared} queued record(s) transmitted. Note: expiry alerting is still off (see KI-307).`, integration: integ };
}
function listInterfaceQueue(a: any): Result {
  const integ = db().integrations.find((i) => i.id === str(a.integration_id));
  if (!integ) return fail("INTEGRATION_NOT_FOUND", `No integration ${a.integration_id}.`);
  const msgs = db().interface_messages.filter((m) => m.integration_id === integ.id).sort((x, y) => x.position - y.position);
  return { ok: true, integration: { id: integ.id, system: integ.system, type: integ.type, status: integ.status, records_pending: integ.records_pending, alerting_enabled: integ.alerting_enabled },
    blocking_message: msgs.find((m) => m.status === "blocking") ?? null, first_messages: msgs.slice(0, 5), known_issue: integ.error_code === "MALFORMED_HL7_SEGMENT" ? ki("KI-302") : null };
}
function quarantineInterfaceMessage(a: any): Result {
  const m = db().interface_messages.find((x) => x.id === str(a.message_id));
  if (!m) return fail("MESSAGE_NOT_FOUND", `No interface message ${a.message_id}.`);
  if (m.status === "quarantined") return { ok: true, changed: false, message: "Message is already quarantined.", interface_message: m };
  m.status = "quarantined";
  return { ok: true, changed: true, message: "Message moved to quarantine. The customer's interface team should correct and resend it. Run restart_interface to resume the feed.", interface_message: m };
}
function restartInterface(a: any): Result {
  const integ = db().integrations.find((i) => i.id === str(a.integration_id));
  if (!integ) return fail("INTEGRATION_NOT_FOUND", `No integration ${a.integration_id}.`);
  if (integ.status !== "halted") return { ok: true, changed: false, message: `Interface is ${integ.status}, not halted.`, integration: integ };
  const blocking = db().interface_messages.find((m) => m.integration_id === integ.id && m.status === "blocking");
  if (blocking) return fail("STILL_BLOCKED", `Restart failed: message ${blocking.id} is still at the head of the queue and will halt the engine again. Quarantine it first.`, { blocking_message: blocking });
  const cleared = integ.records_pending;
  db().interface_messages.filter((m) => m.integration_id === integ.id && m.status === "queued").forEach((m) => (m.status = "processed"));
  Object.assign(integ, { status: "healthy", error_code: null, error_message: null, records_pending: 0, last_successful_sync_at: now() });
  return { ok: true, changed: true, message: `Interface restarted. Backlog of ${cleared} message(s) processed. One message remains quarantined for the customer to correct and resend.`, integration: integ };
}

// ---------- credentialing ----------
function searchProviders(a: any): Result {
  const orgId = str(a.org_id), npi = str(a.npi), name = lc(a.name).replace(/^dr\.?\s*/, "");
  if (!name && !npi) return fail("MISSING_QUERY", "Provide name or npi.");
  const providers = db().providers.filter((p) => (!orgId || p.org_id === orgId) && ((npi && p.npi === npi) || (name && p.name.toLowerCase().includes(name))));
  if (!providers.length) return fail("PROVIDER_NOT_FOUND", "No MSOW credentialing file matches. The provider may only exist in symplr Directory; try get_directory_profiles.");
  return { ok: true, count: providers.length, providers };
}
function listExpiringCredentials(a: any): Result {
  const orgId = str(a.org_id);
  if (!orgId) return fail("MISSING_ORG_ID", "org_id is required.");
  const days = Math.min(Math.max(Number(a.days ?? 60) || 60, 1), 365);
  const cutoff = Date.now() + days * 86400000;
  const expiring = db().providers.filter((p) => p.org_id === orgId).flatMap((p) =>
    p.credentials.filter((c) => new Date(c.expires_on).getTime() <= cutoff).map((c) => ({
      provider: p.name, npi: p.npi, department: p.department, credential: c.type, expires_on: c.expires_on,
      already_expired: new Date(c.expires_on).getTime() < Date.now() }))).sort((x, y) => x.expires_on.localeCompare(y.expires_on));
  return { ok: true, window_days: days, count: expiring.length, expiring };
}

// ---------- symplr Directory ----------
function getDirectoryProfiles(a: any): Result {
  const orgId = str(a.org_id), npi = str(a.npi), name = lc(a.name).replace(/^dr\.?\s*/, ""), state = str(a.sync_state);
  if (!orgId) return fail("MISSING_ORG_ID", "org_id is required.");
  const profiles = db().directory_profiles.filter((p) => p.org_id === orgId && (!npi || p.npi === npi) && (!name || p.provider_name.toLowerCase().includes(name)) && (!state || p.sync_state === state))
    .map((p) => ({ ...p, known_issue: ki(p.known_issue_id) }));
  const problems = profiles.filter((p) => p.sync_state !== "in_sync").length;
  return { ok: true, count: profiles.length, summary: problems ? `${problems} profile(s) out of sync with MSOW.` : "All matching profiles in sync.", profiles };
}
function findProfile(id: unknown) { return db().directory_profiles.find((p) => p.id === str(id)); }
function triggerDirectoryImport(a: any): Result {
  const p = findProfile(a.profile_id);
  if (!p) return fail("PROFILE_NOT_FOUND", `No Directory profile ${a.profile_id}.`);
  if (p.msow_status !== "credentialed") return fail("NOT_ELIGIBLE", "Provider is not credentialed in MSOW, so no Directory profile can be created yet.");
  if (p.directory_status !== "not_created") return { ok: true, changed: false, message: `Profile already exists (${p.directory_status}).`, profile: p };
  Object.assign(p, { directory_status: "active", last_synced_at: now(), sync_state: "in_sync", sync_detail: null, directory_privileges: [...p.msow_privileges], directory_privilege_group: p.msow_privilege_group });
  return { ok: true, changed: true, message: `Provider import ran. ${p.provider_name} now has an active Directory profile and will appear in the public directory on the next publish.`, profile: p };
}
function resyncDirectoryProfile(a: any): Result {
  const p = findProfile(a.profile_id);
  if (!p) return fail("PROFILE_NOT_FOUND", `No Directory profile ${a.profile_id}.`);
  if (p.sync_state === "in_sync") return { ok: true, changed: false, message: "Profile already in sync.", profile: p };
  if (p.sync_state === "missed_sync_window") return fail("USE_IMPORT", "This profile was never created. Use trigger_directory_import instead.");
  if (p.sync_state === "privileges_blocked") return fail("FACILITY_CODE_UNMAPPED", `Resync will skip privileges again: facility code '${p.msow_facility_code}' is not mapped. Add the mapping with update_facility_code_mapping, then run_privilege_sync.`);
  const wasGroupMismatch = p.sync_state === "privilege_group_mismatch";
  if (p.sync_state === "stuck_pending_delete") Object.assign(p, { directory_status: "inactive", directory_privileges: [], directory_privilege_group: null });
  else Object.assign(p, { directory_privileges: [...p.msow_privileges], directory_privilege_group: p.msow_privilege_group, directory_status: p.msow_status === "credentialed" ? "active" : "inactive" });
  Object.assign(p, { sync_state: "in_sync", sync_detail: null, last_synced_at: now() });
  const msg = wasGroupMismatch
    ? "Re-sync corrected the Privilege Group. Warning: this fixes the symptom only. The underlying ordering defect (KI-301) can recur; escalate so engineering fixes the root cause."
    : `Re-sync complete. ${p.provider_name} is now ${p.directory_status} in symplr Directory.`;
  return { ok: true, changed: true, message: msg, profile: p };
}
function getFacilityCodeMappings(a: any): Result {
  const orgId = str(a.org_id);
  if (!orgId) return fail("MISSING_ORG_ID", "org_id is required.");
  const mappings = db().facility_mappings.filter((m) => m.org_id === orgId);
  const mapped = new Set(mappings.map((m) => m.msow_facility_code));
  const unmapped = [...new Set(db().directory_profiles.filter((p) => p.org_id === orgId && !mapped.has(p.msow_facility_code)).map((p) => p.msow_facility_code))];
  return { ok: true, mappings, unmapped_msow_codes_in_use: unmapped };
}
function updateFacilityCodeMapping(a: any): Result {
  const orgId = str(a.org_id), code = str(a.msow_facility_code), fac = str(a.directory_facility);
  if (!orgId || !code || !fac) return fail("MISSING_FIELDS", "org_id, msow_facility_code, and directory_facility are required.");
  const valid = [...new Set(db().facility_mappings.filter((m) => m.org_id === orgId).map((m) => m.directory_facility))];
  if (!valid.includes(fac)) return fail("UNKNOWN_FACILITY", `Directory facility '${fac}' does not exist for this org. Valid facilities: ${valid.join(", ")}.`);
  const existing = db().facility_mappings.find((m) => m.org_id === orgId && m.msow_facility_code === code);
  if (existing) existing.directory_facility = fac; else db().facility_mappings.push({ org_id: orgId, msow_facility_code: code, directory_facility: fac });
  return { ok: true, changed: true, message: `Mapped MSOW facility code '${code}' to '${fac}'. Run run_privilege_sync for affected profiles.` };
}
function runPrivilegeSync(a: any): Result {
  const p = findProfile(a.profile_id);
  if (!p) return fail("PROFILE_NOT_FOUND", `No Directory profile ${a.profile_id}.`);
  if (!db().facility_mappings.some((m) => m.org_id === p.org_id && m.msow_facility_code === p.msow_facility_code))
    return fail("FACILITY_CODE_UNMAPPED", `Privilege sync skipped: facility code '${p.msow_facility_code}' has no Directory mapping.`);
  Object.assign(p, { directory_privileges: [...p.msow_privileges], directory_privilege_group: p.msow_privilege_group, sync_state: "in_sync", sync_detail: null, last_synced_at: now() });
  return { ok: true, changed: true, message: `Privilege sync complete. ${p.provider_name} now shows ${p.directory_privileges.length} privilege(s) in symplr Directory.`, profile: p };
}
function getSyncJobHealth(a: any): Result {
  const orgId = str(a.org_id);
  if (!orgId) return fail("MISSING_ORG_ID", "org_id is required.");
  const jobs = db().sync_jobs.filter((j) => j.org_id === orgId).map((j) => ({ ...j, known_issue: ki(j.known_issue_id) }));
  if (!jobs.length) return fail("NO_SYNC_JOBS", "This organization has no MSOW to Directory sync jobs.");
  return { ok: true, jobs };
}

// ---------- Payer / NPDB ----------
function getNpdbAccount(a: any): Result {
  const acct = db().npdb_accounts.find((n) => n.org_id === str(a.org_id));
  if (!acct) return fail("NO_NPDB_ACCOUNT", "No NPDB account is configured for this organization in symplr Payer.");
  const problems: string[] = [];
  if (acct.query_credit_balance <= 0) problems.push(`Query credit balance is ${acct.query_credit_balance} with ${acct.credit_reload_mode} reload and no low-balance alert. The customer must purchase credits through NPDB.`);
  if (acct.eft_payment_flag !== acct.eft_payment_flag_expected) problems.push("EFT payment flag is enabled but should be disabled, causing a payment configuration conflict. symplr can correct this with update_npdb_settings.");
  return { ok: true, account: acct, detected_problems: problems, known_issue: ki("KI-308") };
}
function updateNpdbSettings(a: any): Result {
  const acct = db().npdb_accounts.find((n) => n.org_id === str(a.org_id));
  if (!acct) return fail("NO_NPDB_ACCOUNT", "No NPDB account for this organization.");
  if (typeof a.eft_payment_flag !== "boolean") return fail("MISSING_FIELDS", "eft_payment_flag (true or false) is required. Credits cannot be added by symplr.");
  acct.eft_payment_flag = a.eft_payment_flag;
  const ready = acct.query_credit_balance > 0 && acct.eft_payment_flag === acct.eft_payment_flag_expected;
  return { ok: true, changed: true, message: ready ? "EFT flag updated. NPDB queries should now succeed." : `EFT flag updated. Queries will still fail until credits are added (balance: ${acct.query_credit_balance}). The customer must purchase credits from NPDB.`, account: acct };
}

// ---------- Care Management ----------
function getServiceAccounts(a: any): Result {
  const list = db().service_accounts.filter((s) => s.org_id === str(a.org_id));
  if (!list.length) return fail("NO_SERVICE_ACCOUNTS", "No service accounts found for this organization.");
  return { ok: true, service_accounts: list.map((s) => ({ ...s, missing_permissions: s.expected_permissions.filter((p) => !s.permissions.includes(p)) })) };
}
function grantServiceAccountPermission(a: any): Result {
  const s = db().service_accounts.find((x) => x.org_id === str(a.org_id) && x.username === str(a.username));
  if (!s) return fail("SERVICE_ACCOUNT_NOT_FOUND", `No service account ${a.username} for this organization.`);
  const perm = str(a.permission).toUpperCase() || "SELECT";
  if (perm !== "SELECT") return fail("NOT_ALLOWED", "Only SELECT can be granted to reporting service accounts.");
  if (s.permissions.includes(perm)) return { ok: true, changed: false, message: `${s.username} already has ${perm} on ${s.schema}.` };
  s.permissions.push(perm); s.recent_failures = 0; s.last_successful_connection_at = now();
  s.last_permission_change = { at: now(), changed_by: "symplr support", action: `GRANT ${perm} ON ${s.schema}` };
  return { ok: true, changed: true, message: `Granted ${perm} on ${s.schema} to ${s.username}. Reporting connections should work now. Recommend reviewing maintenance job MJ-CLEANUP-114 so it stops revoking active service accounts.`, service_account: s };
}

// ---------- symplr Access vendor reps ----------
function lookupVendorRep(a: any): Result {
  const email = lc(a.email);
  if (!email) return fail("MISSING_EMAIL", "email is required.");
  const rep = db().vendor_reps.find((v) => v.email === email);
  if (!rep) return fail("VENDOR_REP_NOT_FOUND", `No symplr Access vendor rep with email ${email}.`);
  const facility_names = db().organizations.filter((o) => rep.facilities.includes(o.id)).map((o) => o.name);
  return { ok: true, vendor_rep: { ...rep, facility_names } };
}
function resendActivationEmail(a: any): Result {
  const rep = db().vendor_reps.find((v) => v.email === lc(a.email));
  if (!rep || !rep.activation) return fail("NO_PENDING_ACTIVATION", "No pending activation for that email.");
  if (rep.activation.status === "completed") return { ok: true, changed: false, message: "Account is already activated." };
  rep.activation.email_sent_at = now(); rep.activation.status = "sent_not_completed";
  return { ok: true, changed: true, message: `Activation email resent to ${rep.activation.email_sent_to} from ${rep.activation.sender}. The link must be opened in a web browser (not the app) and off VPN, or after IT allows symplr.com.` };
}

// ---------- platform ----------
function getPlatformStatus(a: any): Result {
  const product = lc(a.product).replace(/^symplr\s*/, "");
  let incidents = db().incidents;
  if (product) incidents = incidents.filter((i) => i.products.some((p) => p.toLowerCase().includes(product)));
  const active = incidents.filter((i) => i.status !== "resolved");
  return { ok: true, summary: active.length ? `${active.length} active incident(s).` : "All systems operational.", active_incidents: active, recently_resolved: incidents.filter((i) => i.status === "resolved") };
}
function searchKnownIssues(a: any): Result {
  const words = lc(a.query).split(/\s+/).filter((w) => w.length > 2);
  const product = lc(a.product).replace(/^symplr\s*/, "");
  const scored = db().known_issues.map((k) => {
    const text = `${k.title} ${k.summary} ${k.category} ${k.products.join(" ")}`.toLowerCase();
    return { k, score: words.filter((w) => text.includes(w)).length };
  }).filter(({ k, score }) => (!product || k.products.some((p) => p.toLowerCase().includes(product))) && (!words.length || score > 0))
    .sort((x, y) => y.score - x.score || y.k.linked_cases - x.k.linked_cases).slice(0, 5).map(({ k }) => k);
  return { ok: true, count: scored.length, known_issues: scored };
}
function createEscalation(a: any): Result {
  const org_id = str(a.org_id), summary = str(a.summary);
  if (!org_id || !summary) return fail("MISSING_FIELDS", "org_id and summary are required.");
  const severity = ["P1", "P2", "P3"].includes(String(a.severity)) ? String(a.severity) : "P3";
  const esc = { id: `ESC-${4100 + db().escalations.length + 1}`, org_id, product: str(a.product) || "unspecified", severity, summary, created_at: now(), status: "open" as const };
  db().escalations.push(esc);
  const sla = severity === "P1" ? "1 hour" : severity === "P2" ? "4 hours" : "1 business day";
  return { ok: true, escalation: esc, message: `Engineering escalation ${esc.id} created. Target first response: ${sla}.` };
}

// ---------- MCP tool registry ----------
type Tool = { name: string; title: string; description: string; inputSchema: Record<string, unknown>; annotations: Record<string, boolean>; run: (args: any) => Result };
const s = (description: string) => ({ type: "string", description });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required });
const READ = { readOnlyHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false };
const ORG = s("Organization id from lookup_organization, e.g. org_riverbend");

const TOOLS: Tool[] = [
  // read
  { name: "lookup_organization", title: "Look up customer organization", description: "Find the symplr customer (health system or health plan) by email, domain, or name. Returns licensed products, seat usage, support plan, CSM, renewal date, and health score.", inputSchema: obj({ email: s("Customer email; the domain is used"), domain: s("e.g. riverbendhealth.org"), name: s("Partial org name") }), annotations: READ, run: lookupOrganization },
  { name: "lookup_user", title: "Look up symplr customer user", description: "Look up a customer employee by email: status (active, locked, deactivated), SSO, failed logins, products. Not for vendor reps.", inputSchema: obj({ email: s("User email") }, ["email"]), annotations: READ, run: lookupUser },
  { name: "lookup_vendor_rep", title: "Look up symplr Access vendor rep", description: "Look up a vendor rep by email: badge status, missing requirements, login status and recent attempts (country, result), subscription, charges (last 4 of card only), IntelliCentrics notes, migration activation status, and badge hardware.", inputSchema: obj({ email: s("Vendor rep email") }, ["email"]), annotations: READ, run: lookupVendorRep },
  { name: "list_integrations", title: "List integrations", description: "List an organization's integrations and interfaces (Epic, Workday, ADP, UKG, Lawson, HL7 ADT, badge systems) with status, error code, who owns the credential, alerting, and queued records.", inputSchema: obj({ org_id: ORG, status: { type: "string", enum: ["healthy", "degraded", "failing", "halted", "disabled"] } }, ["org_id"]), annotations: READ, run: listIntegrations },
  { name: "list_interface_queue", title: "Inspect interface queue", description: "Show the message queue for an HL7 interface, including the message blocking the feed and what is wrong with it.", inputSchema: obj({ integration_id: s("e.g. int_sb_adt") }, ["integration_id"]), annotations: READ, run: listInterfaceQueue },
  { name: "search_providers", title: "Search MSOW credentialing files", description: "Find a provider's MSOW credentialing file by name or NPI: application status, blocking items, committee date, credentials.", inputSchema: obj({ org_id: ORG, name: s("Provider name"), npi: s("10-digit NPI") }), annotations: READ, run: searchProviders },
  { name: "list_expiring_credentials", title: "List expiring credentials", description: "Provider credentials expiring within N days for an organization, including already expired.", inputSchema: obj({ org_id: ORG, days: { type: "integer", description: "Default 60, max 365" } }, ["org_id"]), annotations: READ, run: listExpiringCredentials },
  { name: "get_directory_profiles", title: "Get symplr Directory profiles", description: "Compare providers' MSOW data with their symplr Directory profiles. Returns directory status, sync state (missed_sync_window, stuck_pending_delete, privileges_blocked, privilege_group_mismatch, out_of_sync), privileges on each side, facility code, and any linked known issue.", inputSchema: obj({ org_id: ORG, name: s("Optional provider name"), npi: s("Optional NPI"), sync_state: s("Optional filter") }, ["org_id"]), annotations: READ, run: getDirectoryProfiles },
  { name: "get_facility_code_mappings", title: "Get facility code mappings", description: "MSOW facility code to symplr Directory facility mappings for an org, plus any codes in use that are not mapped.", inputSchema: obj({ org_id: ORG }, ["org_id"]), annotations: READ, run: getFacilityCodeMappings },
  { name: "get_sync_job_health", title: "Get MSOW to Directory sync job health", description: "Health of the nightly MSOW to Directory sync job: success rate, failed batches, retry policy, how long it has been degraded, and the latest discrepancy audit. Use when a customer reports many discrepancies or asks for a true-up.", inputSchema: obj({ org_id: ORG }, ["org_id"]), annotations: READ, run: getSyncJobHealth },
  { name: "get_npdb_account", title: "Get NPDB account (symplr Payer)", description: "NPDB query account for a Payer customer: credit balance, reload mode, low-balance alert, EFT payment flag, failed queries, raw NPDB responses vs the message users saw, and detected problems.", inputSchema: obj({ org_id: ORG }, ["org_id"]), annotations: READ, run: getNpdbAccount },
  { name: "get_service_accounts", title: "Get service accounts (Care Management)", description: "Database service accounts for reporting (ODBC): permissions vs expected, recent failures, and the last permission change and who made it.", inputSchema: obj({ org_id: ORG }, ["org_id"]), annotations: READ, run: getServiceAccounts },
  { name: "get_platform_status", title: "Get platform status", description: "Active and recently resolved symplr incidents, optionally for one product.", inputSchema: obj({ product: s("Optional product") }), annotations: READ, run: getPlatformStatus },
  { name: "search_known_issues", title: "Search known issues", description: "Search known recurring issues and policies (bugs, sync problems, IntelliCentrics acquisition confusion, geo-blocks, password policy, Gen 1 badges). Returns how many cases are linked and the recommended handling. Use to spot patterns and recurring problems.", inputSchema: obj({ query: s("Keywords from the ticket"), product: s("Optional product") }), annotations: READ, run: searchKnownIssues },
  // write
  { name: "unlock_user", title: "Unlock customer user", description: "Unlock a locked, non-SSO customer user.", inputSchema: obj({ email: s("User email") }, ["email"]), annotations: { ...WRITE, idempotentHint: true }, run: unlockUser },
  { name: "send_password_reset", title: "Send password reset", description: "Send a password reset to a non-SSO customer user. Refused for symplr Access vendor reps by policy.", inputSchema: obj({ email: s("Email") }, ["email"]), annotations: WRITE, run: sendPasswordReset },
  { name: "resync_integration", title: "Resync integration", description: "Retry a degraded or failing integration. Refuses when credentials are expired or an interface is halted, and says what to do instead.", inputSchema: obj({ integration_id: s("Integration id") }, ["integration_id"]), annotations: WRITE, run: resyncIntegration },
  { name: "rotate_integration_token", title: "Rotate integration token", description: "Rotate and re-issue an expired symplr-managed API token, then re-run the job so queued records are sent. Not for customer-owned credentials.", inputSchema: obj({ integration_id: s("Integration id") }, ["integration_id"]), annotations: WRITE, run: rotateIntegrationToken },
  { name: "quarantine_interface_message", title: "Quarantine interface message", description: "Move a malformed message out of an interface queue so the feed can restart.", inputSchema: obj({ message_id: s("Message id from list_interface_queue") }, ["message_id"]), annotations: WRITE, run: quarantineInterfaceMessage },
  { name: "restart_interface", title: "Restart interface", description: "Restart a halted interface and process the backlog. Fails if a blocking message is still at the head of the queue.", inputSchema: obj({ integration_id: s("Integration id") }, ["integration_id"]), annotations: WRITE, run: restartInterface },
  { name: "trigger_directory_import", title: "Trigger Directory provider import", description: "Create a missing symplr Directory profile for a provider credentialed in MSOW.", inputSchema: obj({ profile_id: s("Profile id from get_directory_profiles") }, ["profile_id"]), annotations: WRITE, run: triggerDirectoryImport },
  { name: "resync_directory_profile", title: "Re-sync Directory profile", description: "Re-sync one Directory profile from MSOW (completes stuck deletes, fixes status, location, and Privilege Group).", inputSchema: obj({ profile_id: s("Profile id") }, ["profile_id"]), annotations: WRITE, run: resyncDirectoryProfile },
  { name: "update_facility_code_mapping", title: "Update facility code mapping", description: "Map an MSOW facility code to an existing symplr Directory facility.", inputSchema: obj({ org_id: ORG, msow_facility_code: s("e.g. RBH-MAIN"), directory_facility: s("Existing Directory facility name") }, ["org_id", "msow_facility_code", "directory_facility"]), annotations: WRITE, run: updateFacilityCodeMapping },
  { name: "run_privilege_sync", title: "Run privilege sync", description: "Sync a provider's privileges from MSOW to symplr Directory. Fails if the facility code is unmapped.", inputSchema: obj({ profile_id: s("Profile id") }, ["profile_id"]), annotations: WRITE, run: runPrivilegeSync },
  { name: "update_npdb_settings", title: "Update NPDB account settings", description: "Correct the EFT payment flag on a Payer customer's NPDB account. Cannot add query credits.", inputSchema: obj({ org_id: ORG, eft_payment_flag: { type: "boolean" } }, ["org_id", "eft_payment_flag"]), annotations: WRITE, run: updateNpdbSettings },
  { name: "grant_service_account_permission", title: "Grant service account permission", description: "Re-grant SELECT on the reporting schema to a Care Management service account.", inputSchema: obj({ org_id: ORG, username: s("Service account username"), permission: s("SELECT") }, ["org_id", "username"]), annotations: WRITE, run: grantServiceAccountPermission },
  { name: "resend_activation_email", title: "Resend activation email", description: "Resend the symplr Access account activation email for a migrated vendor rep.", inputSchema: obj({ email: s("Vendor rep email") }, ["email"]), annotations: WRITE, run: resendActivationEmail },
  { name: "create_escalation", title: "Create engineering escalation", description: "File an engineering escalation. Returns an id and response SLA.", inputSchema: obj({ org_id: ORG, product: s("Affected product"), severity: { type: "string", enum: ["P1", "P2", "P3"] }, summary: s("What is broken, impact, what was tried, linked known issue") }, ["org_id", "summary"]), annotations: WRITE, run: createEscalation },
];


// ======================================================================
// v4 additions: TASS, symplr Provider (WAF, NPDB, License Monitor, API),
// Physician Scheduling, Smart Square, Clinical Communications.
// Synthetic data modeled on symplr's KB articles and example cases.
// ======================================================================
const XDAY = 86400000;
const xiso = (d: number) => new Date(Date.now() + d * XDAY).toISOString();
const xdate = (d: number) => xiso(d).slice(0, 10);

function seedExtras() {
  const orgs = [
    { id: "org_harborview", name: "Harborview Medical Center", domain: "harborviewmed-demo.org", type: "Academic medical center", beds: 540, state: "OH",
      tier: "Enterprise", support_plan: "Premier", csm: { name: "Dana Whitfield", email: "dana.whitfield@symplr-demo.com" }, contract_renewal_date: xdate(95), arr_usd: 410000, health_score: "yellow",
      licenses: [ { product: "symplr Provider", seats_purchased: 90, seats_used: 74, environment: "production+test", version: "sProvider 2026.3" }, { product: "License Monitor", seats_purchased: 1, seats_used: 1, environment: "production+test", version: "1.0" } ],
      approved_api_domains: ["harborviewmed-demo.org", "summitintegrations-demo.com"],
      notes: "Upgraded from Web Cactus to sProvider 9 days ago. Credentialing team under pressure from medical staff office." },
    { id: "org_cedarpoint", name: "Cedar Point Health", domain: "cedarpointhealth-demo.org", type: "Regional health system", beds: 880, state: "MI",
      tier: "Enterprise", support_plan: "Premier", csm: { name: "Priya Raman", email: "priya.raman@symplr-demo.com" }, contract_renewal_date: xdate(150), arr_usd: 520000, health_score: "green",
      licenses: [ { product: "symplr Time & Attendance (TASS)", seats_purchased: 11000, seats_used: 10420, environment: "production+test", version: "TASS 8.4" }, { product: "symplr Workforce", seats_purchased: 11000, seats_used: 10420, environment: "production", version: "2026.2" } ],
      notes: "Bi-weekly payroll. Payroll processing runs Mondays." },
    { id: "org_ridgeline", name: "Ridgeline Anesthesia Partners", domain: "ridgelineanesthesia-demo.com", type: "Anesthesia group", beds: 0, state: "MD",
      tier: "Mid-Market", support_plan: "Standard", csm: { name: "Marcus Lee", email: "marcus.lee@symplr-demo.com" }, contract_renewal_date: xdate(60), arr_usd: 96000, health_score: "yellow",
      licenses: [ { product: "Physician Scheduling (sPS)", seats_purchased: 400, seats_used: 362, environment: "production", version: "2026.1" } ],
      notes: "Custom Physician Overtime Report and CRNA/Physician payroll reports. Frequent requests for new OT codes." },
    { id: "org_summit", name: "Summit Regional Health", domain: "summitregional-demo.org", type: "Integrated delivery network", beds: 1210, state: "AZ",
      tier: "Enterprise", support_plan: "Premier", csm: { name: "Priya Raman", email: "priya.raman@symplr-demo.com" }, contract_renewal_date: xdate(210), arr_usd: 640000, health_score: "green",
      licenses: [ { product: "Smart Square", seats_purchased: 14000, seats_used: 12880, environment: "production+train", version: "Modern Scheduler" } ],
      notes: "Centralized staffing office. Recently retired the 'CA II' skill and moved everyone to 'CA'." },
    { id: "org_bayside", name: "Bayside Sports Medicine", domain: "baysidesportsmed-demo.com", type: "Specialty clinic", beds: 0, state: "TX",
      tier: "Commercial", support_plan: "Standard", csm: { name: "Marcus Lee", email: "marcus.lee@symplr-demo.com" }, cre: { name: "Tara Quinn", email: "tara.quinn@symplr-demo.com" }, contract_renewal_date: xdate(38), arr_usd: 14000, health_score: "red",
      licenses: [ { product: "Clinical Communications", seats_purchased: 25, seats_used: 14, environment: "production", version: "6.1" } ],
      notes: "Low usage. Churn risk." },
  ];
  const users = [
    { id: "usr_hv1", org_id: "org_harborview", email: "nalvarez@harborviewmed-demo.org", name: "Nina Alvarez", title: "Credentialing Manager", role: "Org Admin", products: ["symplr Provider", "License Monitor"], status: "active", sso_enabled: true, mfa_enabled: true, failed_login_attempts: 0, last_login_at: xiso(-0.2) },
    { id: "usr_hv2", org_id: "org_harborview", email: "rgupta@harborviewmed-demo.org", name: "Rina Gupta", title: "Credentialing Specialist", role: "Credentialing Specialist", products: ["symplr Provider"], status: "active", sso_enabled: true, mfa_enabled: true, failed_login_attempts: 0, last_login_at: xiso(-3) },
    { id: "usr_cp1", org_id: "org_cedarpoint", email: "mreed@cedarpointhealth-demo.org", name: "Marcus Reed", title: "Time & Attendance Administrator", role: "TA Admin", products: ["symplr Time & Attendance (TASS)"], status: "active", sso_enabled: false, mfa_enabled: true, failed_login_attempts: 0, last_login_at: xiso(-0.1) },
    { id: "usr_rl1", org_id: "org_ridgeline", email: "jmendes@ridgelineanesthesia-demo.com", name: "Julia Mendes", title: "Scheduling & Payroll Administrator", role: "Scheduling Admin", products: ["Physician Scheduling (sPS)"], status: "active", sso_enabled: false, mfa_enabled: true, failed_login_attempts: 0, last_login_at: xiso(-0.3) },
    { id: "usr_sm1", org_id: "org_summit", email: "scole@summitregional-demo.org", name: "Sabrina Cole", title: "Staffing Office Manager", role: "Smart Square Admin", products: ["Smart Square"], status: "active", sso_enabled: true, mfa_enabled: true, failed_login_attempts: 0, last_login_at: xiso(-0.05) },
    { id: "usr_bs1", org_id: "org_bayside", email: "alin@baysidesportsmed-demo.com", name: "Avery Lin", title: "Clinical Director", role: "Org Admin", products: ["Clinical Communications"], status: "active", sso_enabled: false, mfa_enabled: false, failed_login_attempts: 0, last_login_at: xiso(-280) },
  ];

  // KB Article 1 / 2: TASS
  const tass = [
    { org_id: "org_cedarpoint", environment: "production", mode: "restricted", restricted_since: xiso(-0.12),
      detail: "TASS is running in Restricted Mode. Most functionality is unavailable and timekeepers cannot log in. The Primary service lost its database connection during overnight maintenance and did not recover cleanly.",
      services: [
        { name: "Primary service", role: "primary", status: "running (degraded)" },
        { name: "Agents", role: "secondary", status: "running" }, { name: "CalcMeNow", role: "secondary", status: "running" },
        { name: "ProcessMeNow", role: "secondary", status: "running" }, { name: "OSN", role: "secondary", status: "running" },
        { name: "All Devices", role: "secondary", status: "running" } ],
      iis_app_pools: [ { name: "APIHC", status: "started" }, { name: "WAS (APIHC)", status: "started" } ],
      users_affected: "All 10,420 employees and 260 timekeepers", known_issue_id: "KI-T01" },
    { org_id: "org_cedarpoint", environment: "test", mode: "normal", restricted_since: null, detail: "Healthy.", services: [], iis_app_pools: [], users_affected: null, known_issue_id: null },
  ];
  const signoffs = [
    { org_id: "org_cedarpoint", pay_period: "Current period", employees_with_signoff_removed: 37, removed_at: xiso(-1.1),
      trigger: "A timekeeper edited the NEXT pay period while payroll processing was still running for the current period. None of the edits touched current-period dates, but the system removed employee signoffs for the current period.",
      ta_solution_standard_8: { current_value_days: 2, options: [0, 1, 2], note: "Zero is available on newer systems. Path: Configuration > System > Application > Code = SYS > Search > open SYS > Indicator tab > Category: Time and Attendance > TA Solution Standard 8." },
      fix: "Employees need to sign off again for the current period. Review TA Solution Standard 8 with the customer's payroll team.", known_issue_id: "KI-T02" },
  ];

  // KB Article 3: WAF Request Blocked
  const waf_blocks = [
    { email: "rgupta@harborviewmed-demo.org", org_id: "org_harborview", product: "symplr Provider (production)",
      events: [ { at: xiso(-0.08), ip_country: "Canada", ip: "203.0.113.48", result: "Request Blocked (WAF: outside allowed country / unfamiliar IP)" },
                { at: xiso(-0.07), ip_country: "Canada", ip: "203.0.113.48", result: "Request Blocked (WAF)" },
                { at: xiso(-6), ip_country: "United States", ip: "198.51.100.20", result: "Allowed" } ],
      allowlist_request: null, known_issue_id: "KI-P01" },
  ];

  // KB Article 4: NPDB errors
  const npdb_errors = [
    { org_id: "org_harborview", provider: "Dr. Leo Martin", query_type: "One-time query", submitted_at: xiso(-0.25), folder: "Problems",
      error: "H4: This subject is a duplicate of a subject submitted as DCN 5500000183920441.",
      meaning: "The provider was already submitted to the NPDB through sProvider within the last 24 hours.",
      fix: "Retrieve the existing report directly from the NPDB website, or wait 24 hours before resubmitting through sProvider.", fix_owner: "customer" },
    { org_id: "org_harborview", provider: "Dr. Ana Sousa", query_type: "One-time query", submitted_at: xiso(-0.2), folder: "Problems",
      error: "Occupation and licensure is a required element",
      meaning: "The provider's state license record has no Field of Licensure (FOL), or the wrong FOL.",
      fix: "Open the provider's Licenses form, set the correct FOL on the state license, then resubmit.", fix_owner: "customer" },
    { org_id: "org_harborview", provider: "Dr. Ken Ito", query_type: "Continuous Query enrollment", submitted_at: xiso(-0.15), folder: "Problems",
      error: "Incomplete or invalid Organization Name or Type information.",
      meaning: "The provider was submitted as an institution instead of an individual.",
      fix: "On the provider demographics form, change the radio button to 'Individual', then resubmit.", fix_owner: "customer" },
  ];

  // KB Article 5: License Monitor
  const license_monitor = [
    { org_id: "org_harborview",
      client_agent: { host: "HV-LMAGENT-01", service_status: "stopped", stopped_since: xiso(-9), note: "Service did not restart after the sProvider upgrade 9 days ago." },
      operating_mode: { production: "Production", test_environment: "Test", note: "Test environment is correctly set to Test, so there is no duplicate agent against production." },
      counts: { enrolled: 2318, requesting: 52, pending: 0, unread_messages: 0, enrolled_offline: 31, no_match_found: 4 },
      requesting_detail: "52 licenses have been stuck in Requesting for 9 days. Requesting means the customer's client agent is not picking up requests.",
      enrolled_offline: [ { source: "Ohio State Medical Board", license_type: "State medical license", count: 31, since: xiso(-7), coverage_status: "Expected to be online per coverage document", ado_work_item: null } ],
      no_match_found: [ { provider: "Dr. Maya Okonkwo", license: "OH 35.211904", likely_cause: "Provider name changed after marriage; previous name not entered in the 'Other' name fields." } ],
      known_issue_ids: ["KI-P02", "KI-P03"] },
  ];
  const coverage = { permanently_offline: ["AK", "GA Medical Board", "IL", "NE", "UT"], file_download_sources: ["DEA", "FL", "NY", "TN", "VT", "WA", "WY Dental Board"] };

  // KB Article 6: API Gateway / CSSP
  const cssp_requests: any[] = [];

  // KB Articles 7, 8, 9: Physician Scheduling
  const assignment_codes = [
    { org_id: "org_ridgeline", code: "AP-Over", assigncodeid: 59766, hourly_rate: 300, group: 54005,
      layers: { database_group_link: true, backend_constants: true, desktop_extra_fields_array: true, mobile_extra_fields_array: true }, status: "Working" },
    { org_id: "org_ridgeline", code: "TOROver", assigncodeid: 59810, hourly_rate: 350, group: 54005,
      layers: { database_group_link: true, backend_constants: true, desktop_extra_fields_array: true, mobile_extra_fields_array: false },
      status: "Partially configured",
      detail: "TOROver (59810) is linked in TBL_ASSIGNGROUP and in the backend and desktop arrays, but is missing from the mobile app array. Physicians requesting from the mobile app get no Hours/Minutes pop-up, so their overtime is not captured on the Physician Overtime Report.",
      missing_change: { repo: "wfm-spinfusion-spinfinity-ui", path: "src/pages/requests/extra-fields-helper.ts", array: "ridgelinePhysOvertimeCodes", add_id: 59810 } },
  ];
  const pay_codes = [
    { org_id: "org_ridgeline", assign_code: "Hali", assigncodeid: 52419, datetype: 21, day_type: "Weekend", path: "Fixed Shift (no clock record)",
      colnum2_multiplier: 24, colnum3_multiplier: 4.8, net_multiplier: 0.2,
      symptom: "Weekend Fixed Shift rows show Multiplied Hours lower than Raw Hours (24 raw, 4.8 multiplied). Customer requires 1 hour worked = 1 hour reported.",
      expected_colnum3: 24 },
  ];
  const payroll_classes = [
    { org_id: "org_ridgeline", report: "CRNA Payroll", classes: [
      { name: "CRNA A", rate: 137.5, rule: "8hr min + $75 flat" }, { name: "CRNA B", rate: 125, rule: "8hr min + $75 flat" },
      { name: "CRNA C", rate: 150, rule: "8hr min" }, { name: "CRNA D", rate: 162.5, rule: "8hr min" }, { name: "CRNA E", rate: 175, rule: "8hr min" } ] },
    { org_id: "org_ridgeline", report: "Physician Payroll", classes: [
      { name: "Partner", rate: 250, rule: "Straight per hour" }, { name: "Physician D", rate: 212.5, rule: "8hr min" }, { name: "Physician G", rate: 262.5, rule: "8hr min" } ] },
  ];

  // KB Articles 13, 17, 18, 20: Smart Square
  const staff = [
    { org_id: "org_summit", employee_id: "97563", name: "Keisha Morgan", primary_unit: "3 West Med/Surg", primary_skill: "CA",
      units_in_profile: ["3 West Med/Surg", "4 East Telemetry", "5 North Ortho"], open_shift_group: { name: "Med/Surg Float - Care Assistant", skill: "CA II" },
      last_error: { at: xiso(-0.04), message: "Failed to commit your selected shifts. Shift Add Failed. Available unit for placement not found.", attempted_unit: "4 East Telemetry" },
      unit_skills: { "3 West Med/Surg": ["RN", "CA"], "4 East Telemetry": ["RN", "CA"], "5 North Ortho": ["RN", "CA"] },
      diagnosis: "Her Open Shift Group skill is still 'CA II', which Summit retired last week. 'CA II' is not applicable on any unit in her profile, so Smart Square cannot place her.",
      known_issue_id: "KI-S02" },
    { org_id: "org_summit", employee_id: "000261398", name: "Greg Hollis", primary_unit: "6 South Cardiac", primary_skill: "RN",
      units_in_profile: ["6 South Cardiac"], cyclic_patterns: [ { name: "4N Day Rotation", unit: "4 North (former unit)", status: "still on profile" } ], moved_units_at: xiso(-12),
      diagnosis: "Greg moved from 4 North to 6 South 12 days ago. His old 4N cyclic pattern persists because there is no automatic removal; it only drops when someone opens the Cyclic Setup.",
      known_issue_id: "KI-S01" },
    { org_id: "org_summit", employee_id: "69152", name: "Renee Park", primary_unit: "Outpatient Rehab", primary_skill: "PT",
      primary_cost_center: { name: "Outpatient Rehab", in_scope: false }, secondary_cost_centers: [],
      schedule_wiped: [ { at: xiso(-0.6), by: "HRIS feed", reason: "Feed saw no in-scope cost center on her profile and removed her Open Shift Group and future shifts." } ],
      diagnosis: "Support activated an in-scope cost center for her, but it was not kept as a secondary cost center, so the nightly HRIS feed reverted her profile again.",
      known_issue_id: "KI-S03" },
  ];

  // KB Article 12: Clinical Communications
  const usage = [
    { org_id: "org_bayside", product: "Clinical Communications", account_number: "139750", provisioned_users: 14, active_users_last_12_months: 0, last_login_at: xiso(-280),
      features: ["Secure messaging", "On-call scheduling"], messages_last_12_months: 0 },
  ];

  const known_issues = [
    { id: "KI-T01", title: "TASS is in Restricted Mode", products: ["symplr Time & Attendance (TASS)"], category: "Workforce / TASS", status: "by_design", linked_cases: 4, kb_article: "TASS is in Restricted Mode",
      summary: "TASS falls into Restricted Mode and most functionality stops. Fixed by stopping and starting services in a specific order and cycling IIS app pools.",
      recommended_handling: "Use restart_tass_services (it follows the required order: secondaries, then Primary last; wait; Primary first; then secondaries; then cycle APIHC and WAS app pools). Confirm users can log in." },
    { id: "KI-T02", title: "Employee signoff lost after edits to the next pay period", products: ["symplr Time & Attendance (TASS)"], category: "Workforce / TASS", status: "by_design", linked_cases: 3, kb_article: "Employee Signoff Lost",
      summary: "Edits to the upcoming period during payroll processing remove current-period signoffs, depending on 'TA Solution Standard 8'.",
      recommended_handling: "Have employees sign off again, and walk the customer through reviewing TA Solution Standard 8." },
    { id: "KI-P01", title: "Request Blocked (WAF) when accessing symplr Provider", products: ["symplr Provider"], category: "Provider / Access", status: "by_design", linked_cases: 1, kb_article: "Request Blocked error when trying to access product",
      summary: "The web application firewall blocks access from outside the country or from an unfamiliar IP.",
      recommended_handling: "Confirm the block in the WAF log, then submit a WAF request (Help Desk) with submit_waf_request." },
    { id: "KI-P02", title: "License Monitor licenses stuck in Requesting", products: ["License Monitor"], category: "Provider / License Monitor", status: "by_design", linked_cases: 2, kb_article: "License Monitor - Common Support Issues",
      summary: "Requesting means the customer's client agent is not picking up requests, usually because the service is stopped.",
      recommended_handling: "Restart the client agent with restart_license_monitor_agent, then confirm licenses move to Pending. Do not resubmit Pending licenses; that grows the backlog." },
    { id: "KI-P03", title: "License Monitor returns Enrolled - Offline", products: ["License Monitor"], category: "Provider / License Monitor", status: "by_design", linked_cases: 2, kb_article: "License Monitor - Common Support Issues",
      summary: "The crawler for that primary source is offline. Temporary outages need a code change; long-term ones are caused by bot blocking at the source.",
      recommended_handling: "Check check_license_monitor_coverage. If the source should be online and no work item exists, escalate to the License Monitor team with the source, license count and date it went offline." },
    { id: "KI-P04", title: "Common NPDB query errors in sProvider", products: ["symplr Provider"], category: "Provider / NPDB", status: "by_design", linked_cases: 2, kb_article: "Common NPDB Errors",
      summary: "NPDB queries submitted from sProvider land in the Problems folder with an error: H4 duplicate DCN, missing Field of Licensure (occupation and licensure), invalid organization type, or authentication failures.",
      recommended_handling: "Match each error to its fix in the Common NPDB Errors article. These are fixed by the customer in sProvider or on the NPDB website." },
    { id: "KI-P05", title: "Provider API Gateway access requests", products: ["symplr Provider"], category: "Provider / API", status: "by_design", linked_cases: 1, kb_article: "symplr Provider API Gateway – Customer Support Process",
      summary: "Requests for Credential Self-Service Portal (CSSP) access, API credentials or API Gateway access require a named technical contact. Third-party contacts must have an email domain approved for the customer.",
      recommended_handling: "Ask for technical contact name, role and email. Validate the domain, then submit_cssp_access_request. Never ask for or accept API secrets in a ticket." },
    { id: "KI-A01", title: "New overtime code added but not appearing", products: ["Physician Scheduling (sPS)"], category: "Physician Scheduling", status: "by_design", linked_cases: 4, kb_article: "Configuring New Overtime Assignment Codes in Physician Scheduling (sPS)",
      summary: "OT codes must be added in four layers: database group link, backend constants, desktop array, mobile array. A mismatch is the most common cause.",
      recommended_handling: "Use get_assignment_code to find the missing layer, then escalate to engineering with the exact repo, file and array." },
    { id: "KI-A02", title: "Fixed Shift Multiplied Hours not equal to Raw Hours", products: ["Physician Scheduling (sPS)"], category: "Physician Scheduling", status: "by_design", linked_cases: 1, kb_article: "Providence Physician Hours Report — Pay Code Types Guide",
      summary: "Fixed Shift multipliers come from the COLNUM3/COLNUM2 ratio. A wrong COLNUM3 value distorts Multiplied Hours.",
      recommended_handling: "Check get_pay_code_config and correct COLNUM3 with update_pay_code_multiplier after the customer confirms the expected ratio." },
    { id: "KI-S01", title: "Old cyclic pattern persists after a unit move", products: ["Smart Square"], category: "Smart Square", status: "by_design", linked_cases: 1, kb_article: "Team Member Moved Units But Cyclic Pattern for Old Unit Persists",
      summary: "No automatic removal exists. Remove from the profile, then open the Cyclic Setup so it drops off.", recommended_handling: "remove_from_cyclic_pattern." },
    { id: "KI-S02", title: "Open shift error: Available unit for placement not found", products: ["Smart Square"], category: "Smart Square", status: "by_design", linked_cases: 1, kb_article: "Failed to commit your selected shifts. Shift Add Failed. - Open Shift User Error",
      summary: "The staff member's Open Shift Group skill is not applicable on any unit in their profile.",
      recommended_handling: "Prefer correcting the Open Shift Group skill (update_open_shift_group_skill). Only if the skill must stay, add it to the unit and zero it out in the staffing plan." },
    { id: "KI-S03", title: "Out-of-scope staff lose open shift group overnight", products: ["Smart Square"], category: "Smart Square", status: "by_design", linked_cases: 1, kb_article: "Adding an Open Shift Group to Out-of-Scope Staff",
      summary: "If the primary cost center is not switched back within a day, or the in-scope cost center is not kept as secondary, the HRIS feed reverts the profile.",
      recommended_handling: "Follow the article: keep the in-scope cost center as a secondary cost center, restore the preferred shift." },
    { id: "KI-C01", title: "Clinical Communications contract cancellation requests", products: ["Clinical Communications"], category: "Clinical Communications", status: "by_design", linked_cases: 1, kb_article: "Processing Request for Contract Cancellation from Clinical Communications Customer",
      summary: "Cancellations need a formal written request on the case, then hand-off to the customer's CRE, who opens the RevOps case.",
      recommended_handling: "Ask for a written request with product name and termination date, then route to the CRE and RevOps. Do not cancel anything in support." },
  ];
  return { orgs, users, tass, signoffs, waf_blocks, npdb_errors, license_monitor, coverage, cssp_requests, assignment_codes, pay_codes, payroll_classes, staff, usage, known_issues };
}

const gx = globalThis as unknown as { __symplrExtras?: ReturnType<typeof seedExtras> };
const ex = () => (gx.__symplrExtras ??= seedExtras());
// Make the new orgs, users and known issues visible to the existing tools.
function ensureExtras() {
  const d: any = db(), e = ex();
  for (const o of e.orgs) if (!d.organizations.some((x: any) => x.id === o.id)) d.organizations.push(o);
  for (const u of e.users) if (!d.users.some((x: any) => x.email === u.email)) d.users.push(u);
  for (const k of e.known_issues) if (!d.known_issues.some((x: any) => x.id === k.id)) d.known_issues.push(k);
}
const xki = (id: string | null) => (id ? (db() as any).known_issues.find((k: any) => k.id === id) ?? null : null);
const needOrg = (a: any) => str(a.org_id);

function getTassEnvironment(a: any): Result {
  const list = ex().tass.filter((t) => t.org_id === needOrg(a) && (!a.environment || t.environment === lc(a.environment)));
  if (!list.length) return fail("NO_TASS", "No TASS environment found for this organization.");
  return { ok: true, environments: list.map((t) => ({ ...t, known_issue: xki(t.known_issue_id) })) };
}
function restartTassServices(a: any): Result {
  const env = ex().tass.find((t) => t.org_id === needOrg(a) && t.environment === (lc(a.environment) || "production"));
  if (!env) return fail("NO_TASS", "No TASS environment found.");
  if (env.mode !== "restricted") return { ok: true, changed: false, message: `TASS ${env.environment} is not in Restricted Mode. No restart needed.` };
  const log = [
    "1. Stopped secondary services: Agents, CalcMeNow, ProcessMeNow, OSN, All Devices",
    "2. Stopped Primary service (last)",
    "3. Waited 4 minutes",
    "4. Started Primary service (first) and confirmed it was fully up",
    "5. Started secondary services: Agents, CalcMeNow, ProcessMeNow, OSN, All Devices",
    "6. Cycled IIS application pools on the web server: APIHC (stop/start), WAS for APIHC (stop/start)",
  ];
  Object.assign(env, { mode: "normal", restricted_since: null, detail: "Healthy. Restricted Mode cleared after ordered service restart.", users_affected: null });
  env.services.forEach((s: any) => (s.status = "running"));
  return { ok: true, changed: true, message: `TASS ${env.environment} is out of Restricted Mode. Timekeepers can log in again.`, steps_performed: log };
}
function getTimecardSignoffs(a: any): Result {
  const s = ex().signoffs.filter((x) => x.org_id === needOrg(a));
  if (!s.length) return fail("NO_SIGNOFF_EVENTS", "No signoff removals found.");
  return { ok: true, events: s.map((x) => ({ ...x, known_issue: xki(x.known_issue_id) })) };
}
function getAccessBlockLog(a: any): Result {
  const b = ex().waf_blocks.find((x) => x.email === lc(a.email));
  if (!b) return { ok: true, blocked: false, message: "No WAF blocks found for that user." };
  return { ok: true, blocked: true, ...b, known_issue: xki(b.known_issue_id) };
}
function submitWafRequest(a: any): Result {
  const b = ex().waf_blocks.find((x) => x.email === lc(a.email));
  if (!b) return fail("NO_BLOCK", "No WAF block on record for that user; a WAF request is not needed.");
  if (b.allowlist_request) return { ok: true, changed: false, message: `WAF request already submitted: ${(b.allowlist_request as any).id}.` };
  (b as any).allowlist_request = { id: "IVT-WAF-" + (40200 + Math.floor(Math.random() * 90)), submitted_at: new Date().toISOString(), reason: str(a.reason) || "User accessing from outside the US / unfamiliar IP" };
  return { ok: true, changed: true, message: `Help Desk WAF request ${(b as any).allowlist_request.id} submitted (Ivanti Self Service, WAF Request). Typical turnaround: same business day.`, request: (b as any).allowlist_request };
}
function getNpdbQueryErrors(a: any): Result {
  const list = ex().npdb_errors.filter((e) => e.org_id === needOrg(a) && (!a.provider || e.provider.toLowerCase().includes(lc(a.provider).replace(/^dr\.?\s*/, ""))));
  return { ok: true, count: list.length, queries_in_problems_folder: list, known_issue: xki("KI-P04") };
}
function getLicenseMonitorStatus(a: any): Result {
  const lm = ex().license_monitor.find((l) => l.org_id === needOrg(a));
  if (!lm) return fail("NO_LICENSE_MONITOR", "License Monitor is not enabled for this organization.");
  return { ok: true, ...lm, known_issues: lm.known_issue_ids.map(xki) };
}
function restartLicenseMonitorAgent(a: any): Result {
  const lm: any = ex().license_monitor.find((l) => l.org_id === needOrg(a));
  if (!lm) return fail("NO_LICENSE_MONITOR", "License Monitor is not enabled for this organization.");
  if (lm.client_agent.service_status === "running") return { ok: true, changed: false, message: "Client agent is already running." };
  const moved = lm.counts.requesting;
  lm.client_agent = { ...lm.client_agent, service_status: "running", stopped_since: null, restarted_at: new Date().toISOString(), event_log: "No errors after restart." };
  lm.counts.pending += moved; lm.counts.requesting = 0;
  lm.requesting_detail = `Client agent restarted. ${moved} licenses moved from Requesting to Pending and are queued for monitoring. Do not resubmit them.`;
  return { ok: true, changed: true, message: lm.requesting_detail };
}
function checkLicenseMonitorCoverage(a: any): Result {
  const source = str(a.source) || str(a.state);
  const c = ex().coverage;
  const perm = c.permanently_offline.find((s) => source && s.toLowerCase().startsWith(source.toLowerCase().slice(0, 2)) && source.length <= 3) ?? c.permanently_offline.find((s) => source && s.toLowerCase() === source.toLowerCase());
  if (perm) return { ok: true, source, coverage: "Long-term offline (source blocks automated access). symplr is pursuing partnerships; customer relationships with the source can help.", ado_work_item: "existing (long-term)" };
  const lm = ex().license_monitor.flatMap((l) => l.enrolled_offline).find((o) => o.source.toLowerCase().includes(lc(source).replace(/^oh(io)?$/, "ohio")));
  if (lm) return { ok: true, source: lm.source, coverage: "Should be online per the current coverage document. Crawler is temporarily offline, which usually means a code change is required.", ado_work_item: lm.ado_work_item, next_step: lm.ado_work_item ? "Track the existing work item." : "No work item exists. Escalate to the License Monitor team (create_escalation) so one is created." };
  return { ok: true, source, coverage: "Supported and online.", ado_work_item: null };
}
function submitCsspAccessRequest(a: any): Result {
  const org: any = ex().orgs.find((o) => o.id === needOrg(a));
  if (!org) return fail("ORG_NOT_FOUND", "Unknown organization.");
  const name = str(a.contact_name), email = lc(a.contact_email), role = str(a.contact_role);
  if (!name || !email || !role) return fail("MISSING_TECHNICAL_CONTACT", "Per the API Gateway process, collect the technical contact's name, role/title and email (send the 'Provider API Access Request' template) before submitting.");
  const domain = email.split("@")[1];
  if (!(org.approved_api_domains ?? [org.domain]).includes(domain))
    return fail("DOMAIN_NOT_APPROVED", `${domain} is not an approved email domain for ${org.name}. Third-party resources must use a domain approved for the customer. Ask the customer to confirm or approve the partner before submitting.`, { approved_domains: org.approved_api_domains });
  const req = { id: "IVT-CSSP-" + (71000 + ex().cssp_requests.length + 1), org_id: org.id, contact_name: name, contact_email: email, contact_role: role, submitted_at: new Date().toISOString() };
  ex().cssp_requests.push(req);
  return { ok: true, changed: true, message: `Credential Self-Service Portal (CSSP) access request ${req.id} submitted in Ivanti for ${name}. API credentials are generated by the customer in CSSP; never send secrets through the case.`, request: req };
}
function getAssignmentCode(a: any): Result {
  const list = ex().assignment_codes.filter((c) => c.org_id === needOrg(a) && (!a.code || c.code.toLowerCase() === lc(a.code)));
  if (!list.length) return fail("CODE_NOT_FOUND", "No assignment code matches.");
  return { ok: true, codes: list, known_issue: xki("KI-A01") };
}
function getPayCodeConfig(a: any): Result {
  const list = ex().pay_codes.filter((p) => p.org_id === needOrg(a) && (!a.assign_code || p.assign_code.toLowerCase() === lc(a.assign_code)));
  if (!list.length) return fail("PAY_CODE_NOT_FOUND", "No pay code configuration matches.");
  return { ok: true, pay_codes: list, known_issue: xki("KI-A02") };
}
function updatePayCodeMultiplier(a: any): Result {
  const p: any = ex().pay_codes.find((x) => x.org_id === needOrg(a) && x.assigncodeid === Number(a.assigncodeid) && x.datetype === Number(a.datetype));
  if (!p) return fail("PAY_CODE_NOT_FOUND", "No matching ASSIGNCODEID + DATETYPE.");
  const v = Number(a.colnum3_multiplier);
  if (!(v > 0)) return fail("INVALID_VALUE", "colnum3_multiplier must be a positive number.");
  const before = p.colnum3_multiplier;
  Object.assign(p, { colnum3_multiplier: v, net_multiplier: +(v / p.colnum2_multiplier).toFixed(3) });
  return { ok: true, changed: true, message: `Updated COLNUM3 for ASSIGNCODEID ${p.assigncodeid}, DATETYPE ${p.datetype}: ${before} -> ${v}. Net multiplier is now ${p.net_multiplier}x. Re-run the report to confirm Raw = Multiplied.` };
}
function getPayrollClasses(a: any): Result {
  const list = ex().payroll_classes.filter((p) => p.org_id === needOrg(a));
  if (!list.length) return fail("NO_PAYROLL_CLASSES", "No payroll classes found.");
  return { ok: true, reports: list };
}
function getStaffProfile(a: any): Result {
  const q = lc(a.employee_id) || lc(a.name);
  const s = ex().staff.find((x) => x.org_id === needOrg(a) && (x.employee_id === q || x.name.toLowerCase().includes(q)));
  if (!s) return fail("STAFF_NOT_FOUND", "No Smart Square staff profile matches.");
  return { ok: true, staff: s, known_issue: xki(s.known_issue_id) };
}
function updateOpenShiftGroupSkill(a: any): Result {
  const s: any = ex().staff.find((x) => x.org_id === needOrg(a) && x.employee_id === str(a.employee_id));
  if (!s?.open_shift_group) return fail("STAFF_NOT_FOUND", "No staff member with an open shift group matches.");
  const skill = str(a.skill);
  const valid = new Set(Object.values(s.unit_skills as Record<string, string[]>).flat());
  if (!valid.has(skill)) return fail("SKILL_NOT_ON_UNITS", `'${skill}' is not configured on any unit in ${s.name}'s profile, so open shift placement would still fail.`);
  const before = s.open_shift_group.skill;
  s.open_shift_group.skill = skill; s.last_error = null; s.diagnosis = "Resolved: Open Shift Group skill matches the profile's units.";
  return { ok: true, changed: true, message: `${s.name}'s Open Shift Group skill changed from '${before}' to '${skill}'. Open shifts can now be picked up on ${s.units_in_profile.join(", ")} now.` };
}
function removeFromCyclicPattern(a: any): Result {
  const s: any = ex().staff.find((x) => x.org_id === needOrg(a) && x.employee_id === str(a.employee_id));
  if (!s?.cyclic_patterns?.length) return fail("NO_PATTERN", "No cyclic pattern to remove.");
  const name = str(a.pattern) || s.cyclic_patterns[0].name;
  const p = s.cyclic_patterns.find((c: any) => c.name.toLowerCase() === name.toLowerCase());
  if (!p) return fail("NO_PATTERN", `No pattern named ${name} on this profile.`);
  s.cyclic_patterns = s.cyclic_patterns.filter((c: any) => c !== p);
  s.diagnosis = "Resolved: old cyclic pattern removed.";
  return { ok: true, changed: true, message: `Removed ${s.name} from '${p.name}' on the profile and opened the Cyclic Setup definition so the pattern dropped off (no longer core to ${p.unit}).` };
}
function getAccountUsage(a: any): Result {
  const u = ex().usage.find((x) => x.org_id === needOrg(a));
  if (!u) return fail("NO_USAGE", "No usage data for this organization.");
  const org: any = ex().orgs.find((o) => o.id === u.org_id);
  return { ok: true, usage: u, cre: org?.cre ?? null, known_issue: xki("KI-C01") };
}

const XTOOLS: Tool[] = [
  { name: "get_tass_environment", title: "Get TASS environment status", description: "Time & Attendance (TASS) status per environment: Restricted Mode, services, IIS app pools, users affected.", inputSchema: obj({ org_id: ORG, environment: s("production or test") }, ["org_id"]), annotations: READ, run: getTassEnvironment },
  { name: "restart_tass_services", title: "Restart TASS services (ordered)", description: "Clear TASS Restricted Mode by stopping and starting services in the required order and cycling the APIHC and WAS app pools.", inputSchema: obj({ org_id: ORG, environment: s("production or test") }, ["org_id"]), annotations: WRITE, run: restartTassServices },
  { name: "get_timecard_signoffs", title: "Get removed timecard signoffs", description: "Employee signoffs removed in TASS, what triggered it, and the TA Solution Standard 8 indicator value.", inputSchema: obj({ org_id: ORG }, ["org_id"]), annotations: READ, run: getTimecardSignoffs },
  { name: "get_access_block_log", title: "Get WAF access block log", description: "Web application firewall blocks for a user: country, IP, result. Explains 'Request Blocked' errors.", inputSchema: obj({ email: s("User email") }, ["email"]), annotations: READ, run: getAccessBlockLog },
  { name: "submit_waf_request", title: "Submit WAF request", description: "Submit the Help Desk WAF Request for a blocked user.", inputSchema: obj({ email: s("Blocked user email"), reason: s("Why access is needed, e.g. traveling in Canada") }, ["email"]), annotations: WRITE, run: submitWafRequest },
  { name: "get_npdb_query_errors", title: "Get NPDB query errors (sProvider)", description: "NPDB queries in the sProvider Problems folder with the exact error, what it means, and the fix.", inputSchema: obj({ org_id: ORG, provider: s("Optional provider name") }, ["org_id"]), annotations: READ, run: getNpdbQueryErrors },
  { name: "get_license_monitor_status", title: "Get License Monitor status", description: "License Monitor health: client agent service, operating mode, counts by status (requesting, pending, enrolled-offline, no match), and details.", inputSchema: obj({ org_id: ORG }, ["org_id"]), annotations: READ, run: getLicenseMonitorStatus },
  { name: "check_license_monitor_coverage", title: "Check License Monitor coverage", description: "Whether a primary source (state board) should be online, is temporarily offline, or is long-term offline, and whether a work item exists.", inputSchema: obj({ source: s("State or board, e.g. OH or Ohio State Medical Board") }, ["source"]), annotations: READ, run: checkLicenseMonitorCoverage },
  { name: "restart_license_monitor_agent", title: "Restart License Monitor client agent", description: "Restart the customer's License Monitor client agent service so stuck Requesting licenses are picked up.", inputSchema: obj({ org_id: ORG }, ["org_id"]), annotations: WRITE, run: restartLicenseMonitorAgent },
  { name: "submit_cssp_access_request", title: "Submit CSSP API access request", description: "Submit the Ivanti Credential Self-Service Portal request for Provider API access. Requires technical contact name, role and email; enforces approved email domains.", inputSchema: obj({ org_id: ORG, contact_name: s("Technical contact name"), contact_email: s("Technical contact email"), contact_role: s("Role/title") }, ["org_id"]), annotations: WRITE, run: submitCsspAccessRequest },
  { name: "get_assignment_code", title: "Get Physician Scheduling assignment code", description: "Shows whether an overtime assignment code is configured in all four layers (database group, backend, desktop, mobile) and what is missing.", inputSchema: obj({ org_id: ORG, code: s("e.g. TOROver") }, ["org_id"]), annotations: READ, run: getAssignmentCode },
  { name: "get_pay_code_config", title: "Get pay code multiplier config", description: "Fixed Shift pay code multiplier configuration (COLNUM2/COLNUM3) and the resulting net multiplier.", inputSchema: obj({ org_id: ORG, assign_code: s("e.g. Hali") }, ["org_id"]), annotations: READ, run: getPayCodeConfig },
  { name: "update_pay_code_multiplier", title: "Update pay code multiplier", description: "Correct COLNUM3 for an ASSIGNCODEID and DATETYPE.", inputSchema: obj({ org_id: ORG, assigncodeid: { type: "integer" }, datetype: { type: "integer" }, colnum3_multiplier: { type: "number" } }, ["org_id", "assigncodeid", "datetype", "colnum3_multiplier"]), annotations: WRITE, run: updatePayCodeMultiplier },
  { name: "get_payroll_classes", title: "Get payroll classes", description: "CRNA and Physician payroll classes with rates and pay rules.", inputSchema: obj({ org_id: ORG }, ["org_id"]), annotations: READ, run: getPayrollClasses },
  { name: "get_staff_profile", title: "Get Smart Square staff profile", description: "Smart Square staff profile by employee ID or name: units, skills, open shift group, cyclic patterns, cost centers, recent errors, and a diagnosis.", inputSchema: obj({ org_id: ORG, employee_id: s("Employee ID"), name: s("Staff name") }, ["org_id"]), annotations: READ, run: getStaffProfile },
  { name: "update_open_shift_group_skill", title: "Update open shift group skill", description: "Change a staff member's Open Shift Group skill to one configured on their units.", inputSchema: obj({ org_id: ORG, employee_id: s("Employee ID"), skill: s("e.g. CA") }, ["org_id", "employee_id", "skill"]), annotations: WRITE, run: updateOpenShiftGroupSkill },
  { name: "remove_from_cyclic_pattern", title: "Remove staff from old cyclic pattern", description: "Remove a staff member from a cyclic pattern for a unit they left.", inputSchema: obj({ org_id: ORG, employee_id: s("Employee ID"), pattern: s("Pattern name") }, ["org_id", "employee_id"]), annotations: WRITE, run: removeFromCyclicPattern },
  { name: "get_account_usage", title: "Get product usage", description: "Product usage for an account over the last 12 months (users, logins, features) and the assigned CRE.", inputSchema: obj({ org_id: ORG }, ["org_id"]), annotations: READ, run: getAccountUsage },
];

TOOLS.push(...XTOOLS);

// ---------- JSON-RPC plumbing ----------
const SERVER = { name: "symplr-mock", version: "4.0.0" };
const SUPPORTED = ["2025-06-18", "2025-03-26", "2024-11-05"];
type RpcReq = { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: any };
const ok = (id: RpcReq["id"], result: unknown) => ({ jsonrpc: "2.0", id, result });
const err = (id: RpcReq["id"], code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

function authorized(req: NextRequest) {
  const expected = process.env.MOCK_API_KEY;
  if (!expected) return false;
  const k = req.headers.get("x-api-key") ?? req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? req.nextUrl.searchParams.get("key");
  return k === expected;
}
function handle(m: RpcReq) {
  switch (m.method) {
    case "initialize": {
      const v = m.params?.protocolVersion;
      return ok(m.id, { protocolVersion: SUPPORTED.includes(v) ? v : SUPPORTED[0], capabilities: { tools: { listChanged: false } }, serverInfo: SERVER,
        instructions: "Mock symplr back office with synthetic data. Identify the customer or vendor rep first, search the knowledge base for the matching article, investigate with read tools, check search_known_issues for patterns (each lists its kb_article), then act." });
    }
    case "ping": return ok(m.id, {});
    case "tools/list": return ok(m.id, { tools: TOOLS.map(({ run, ...t }) => t) });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === m.params?.name);
      if (!tool) return err(m.id, -32602, `Unknown tool: ${m.params?.name}`);
      try {
        const result = tool.run(m.params?.arguments ?? {});
        return ok(m.id, { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result, isError: result.ok === false });
      } catch (e) {
        return ok(m.id, { content: [{ type: "text", text: `Tool error: ${e instanceof Error ? e.message : "unknown"}` }], isError: true });
      }
    }
    case "resources/list": return ok(m.id, { resources: [] });
    case "prompts/list": return ok(m.id, { prompts: [] });
    default: return err(m.id, -32601, `Method not found: ${m.method}`);
  }
}
export async function POST(req: NextRequest) {
  if (!process.env.MOCK_API_KEY) return NextResponse.json(err(null, -32000, "Server missing MOCK_API_KEY"), { status: 500 });
  if (!authorized(req)) return NextResponse.json(err(null, -32001, "Unauthorized: missing or invalid API key"), { status: 401 });
  if (req.nextUrl.searchParams.get("reset")) { resetDb(); gx.__symplrExtras = undefined; ensureExtras(); return NextResponse.json({ ok: true, message: "symplr mock data reset to seed (all product areas)." }); }
  ensureExtras();
  let payload: RpcReq | RpcReq[];
  try { payload = await req.json(); } catch { return NextResponse.json(err(null, -32700, "Parse error"), { status: 400 }); }
  const batch = Array.isArray(payload) ? payload : [payload];
  const responses = batch.filter((m) => m.id !== undefined && m.id !== null).map(handle);
  batch.filter((m) => m.id === undefined || m.id === null).forEach(handle);
  if (!responses.length) return new NextResponse(null, { status: 202 });
  return NextResponse.json(Array.isArray(payload) ? responses : responses[0]);
}
export function GET() { return new NextResponse("Method Not Allowed", { status: 405, headers: { Allow: "POST" } }); }
export function DELETE() { return new NextResponse(null, { status: 405 }); }
