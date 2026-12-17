const fs = require("node:fs");
const path = require("node:path");
const root = path.join(__dirname, "..");
const read = name => fs.readFileSync(path.join(root, name), "utf8");
const server = read("server.mjs");
const worker = read("worker.mjs");
const dashboard = read("public/dashboard.html");
const index = read("public/index.html");
const admin = read("public/admin.html");
const forgot = read("public/forgot-password.html");
const reset = read("public/reset-password.html");
const setPassword = read("public/set-password.html");
const wrangler = read("wrangler.jsonc");
const packageJson = JSON.parse(read("package.json"));
const deployGuide = read("CLOUDFLARE_DEPLOY.md");
const readinessChecklist = read("DEPLOYMENT_CHECKLIST.md");
const routes = [...server.matchAll(/app\.(?:get|post|patch|put|delete)\(["']([^"']+)["']/g)].map(match => match[1]);
const requiredRoutes = ["/api/dashboard","/api/profile/plan","/api/profile/target","/api/profile/settings","/api/profile/email","/api/profile/password","/api/password/forgot","/api/password/recovery-status","/api/password/recovery-session","/api/password/recovery-complete","/api/admin/password-recovery","/api/admin/password-recovery/:id/approve","/api/admin/password-recovery/:id/reject","/api/password/reset","/api/support-requests","/api/contributions/submit","/api/admin/summary","/api/admin/users","/api/admin/contributions","/api/admin/contributions/:id/approve","/api/admin/contributions/:id/credit","/api/admin/contributions/:id/reject","/api/admin/referrals","/api/webhooks/smartsupp","/api/admin/visitors"];
for (const route of requiredRoutes) if (!routes.includes(route)) throw new Error("Missing server route: " + route);
const requiredUi = [
  [dashboard,'api("/api/dashboard"'],[dashboard,'api("/api/profile/plan"'],[dashboard,'api("/api/profile/target"'],
  [dashboard,'api("/api/profile/settings"'],[dashboard,'api("/api/profile/email"'],[dashboard,'api("/api/profile/password"'],
  [dashboard,'id="copyId"'],[dashboard,'id="copyIdSettings"'],[dashboard,'id="avatarFile"'],[dashboard,'id="adminEntry"'],[dashboard,'id="saveProfile"'],[dashboard,'id="saveEmail"'],[dashboard,'id="savePassword"'],[dashboard,'id="confirmPassword"'],[dashboard,'value="ar"'],[dashboard,"Your support is entirely voluntary."],[dashboard,"Contributions do not currently provide ownership, guaranteed dividends or financial returns."],[dashboard,"may explore legally approved dividend arrangements"],[index,"potential dividend arrangements where permitted."],[index,"do not currently provide ownership, guaranteed dividends, financial returns, employment or entitlement to free construction services."],
  [index,'location.replace("/dashboard.html")'],[index,'href="/forgot-password.html"'],
  [forgot,'/api/password/forgot'],[forgot,'Request Account Reset'],[forgot,'/api/password/recovery-status'],[setPassword,'/api/password/recovery-complete'],[setPassword,'requiresPasswordChange'],[admin,'/api/admin/password-recovery'],[admin,'Approve passwordless access'],[reset,'/api/password/reset'],[admin,'/api/admin/contributions']
];
for (const [source,needle] of requiredUi) if (!source.includes(needle)) throw new Error("Missing UI/API contract: " + needle);
if (admin.includes("$('create').onsubmit") || admin.includes('$("create").onsubmit')) throw new Error("Admin board must not bind a removed payment-creation form.");
if (!worker.includes("await initializeDatabase(init)") || !worker.includes('schema: "ready"')) throw new Error("Worker must initialize PostgreSQL schema before serving API requests and report schema readiness.");
if (!server.includes('"announcement_comments"')) throw new Error("Worker schema readiness must require the announcement_comments table used by community discussion routes.");
if (admin.includes('id="manualCreditForm"') || admin.includes("＋ Add funding request") || admin.includes("manual-credit")) throw new Error("Admin must not create funding entries; supporters submit payment requests.");
if (!admin.includes("Review & accept/reject requests") || !admin.includes("ACCEPT & CREDIT") || !admin.includes("Accept & Credit adds the requested amount") || !server.includes('app.patch("/api/admin/contributions/:id/approve"') || !server.includes("status='verified',approved_by=$1,approved_at=NOW(),verified_by=$1,verified_at=NOW()") || !server.includes("accept_and_credit_contribution")) throw new Error("Accepting a supporter payment request must atomically credit the supporter balance.");
if (!dashboard.includes('class="sidebar"') || !admin.includes('class="sidebar"')) throw new Error("Supporter and admin portals must include the approved sidebar navigation.");
if (!index.includes("--g:#14263d") || !dashboard.includes("--green:#14263d") || !admin.includes("--green:#14263d")) throw new Error("Corporate navy and champagne-gold identity is missing from one or more portals.");
if (!server.includes("idx_contributions_active_reference")) throw new Error("Active contribution references must be unique at the database level.");
if (!worker.includes('import { httpServerHandler } from "cloudflare:node"') || !worker.includes("const server = createServer(app)") || !worker.includes("const nodeHandler = httpServerHandler(server)") || !worker.includes("nodeHandler.fetch(request, env, ctx)") || !worker.includes('typeof nodeHandler.fetch !== "function"') || !worker.includes("withWorkerDatabase(env.HYPERDRIVE.connectionString")) throw new Error("Worker must expose Express through Cloudflare's Fetch-compatible HTTP server handler and use a request-scoped Hyperdrive client.");
if (!server.includes("new AsyncLocalStorage()") || !server.includes("databaseContext.run(client,handler)") || !server.includes("pruneSessionInterval:cloudflareWorker?false:900") || server.includes("workerRequestClients")) throw new Error("Worker database access must remain request-scoped for the full adapter call and background session pruning must be disabled.");
if (worker.includes("nodeServer.listen(") || worker.includes("handleAsNodeRequest(") || worker.includes("app.listen(8787)")) throw new Error("Legacy HTTP adapter startup must not be present.");
if (!wrangler.includes('"binding": "HYPERDRIVE"') || !wrangler.includes('"binding": "ASSETS"')) throw new Error("Required Cloudflare bindings are missing.");
if (!wrangler.includes('"previews"') || !wrangler.includes('"hyperdrive"') || !wrangler.includes('"id": "fe8002f18dd840709c22a0af9905be91"')) throw new Error("Wrangler preview Hyperdrive configuration is missing or does not match the Cloudflare preview resource.");
if (!server.includes("req.rawBody=bytes.slice()") || !server.includes("verifySmartsuppWebhook") || !server.includes("ON CONFLICT(webhook_id) DO NOTHING") || !server.includes("visitor_events")) throw new Error("Signed, timestamp-bounded, idempotent Smartsupp visitor webhook is incomplete.");
if (!server.includes('"visitor_events"')) throw new Error("Worker startup must verify the visitor_events migration before reporting schema readiness.");
if (!worker.includes("SMARTSUPP_WEBHOOK_SECRET: env.SMARTSUPP_WEBHOOK_SECRET || \"\"")) throw new Error("Worker must pass the Smartsupp webhook secret from a secret binding into the server runtime.");
if (!admin.includes("/api/admin/visitors") || !admin.includes("visitorSummary") || !index.includes("A HOME FOR EVERYONE. DIGNITY, COMFORT AND HOPE.") || !index.includes("No housing donations are being accepted")) throw new Error("Community housing disclosure or admin visitor activity panel is missing.");
if (packageJson.scripts?.deploy !== "bunx wrangler@4.160.0 deploy" || packageJson.scripts?.preview !== "bunx wrangler@4.160.0 dev" || packageJson.scripts?.["deploy:check"] !== "bunx wrangler@4.160.0 deploy --dry-run") throw new Error("Deployment scripts must use wrangler deploy for production and wrangler dev for local preview.");
if (deployGuide.includes("feature/cloudflare-workers") || !deployGuide.includes("rebuild/professional-functional") || !deployGuide.includes("npx wrangler@4.160.0 deploy")) throw new Error("Cloudflare deployment guide contains an outdated branch or deploy command.");
if (!readinessChecklist.includes("does not automatically email a reset link") || !readinessChecklist.includes("Do not launch for real supporters")) throw new Error("Production checklist must disclose current password-recovery and launch-readiness limitations.");
if (!server.includes("passwordless_recovery_requests") || !server.includes("session_hash") || !server.includes("mustChangePassword") || !admin.includes("same browser") || !forgot.includes("same browser") || !setPassword.includes("Create your new password")) throw new Error("Browser-bound admin-approved passwordless account recovery is incomplete.");
if (!server.includes("referral_code") || !server.includes("CREATE TABLE IF NOT EXISTS referrals") || !server.includes("idx_users_referral_code")) throw new Error("Supporter referral schema and unique codes are missing.");
if (!server.includes("DEFAULT 20 CHECK(points_awarded>=0)") || !server.includes("pointsPerRegistration:20")) throw new Error("Successful referral registrations must award exactly 20 points.");
if (!index.includes('id="companyLanguageSelect"') || !index.includes('src="/language.js"') || !dashboard.includes('src="/language.js"')) throw new Error("Homepage and supporter dashboard must load the shared language selector and translation script.");
if (!dashboard.includes('id="referrals"') || !dashboard.includes('id="copyReferralLink"') || !dashboard.includes('id="shareReferralWhatsApp"') || !index.includes('referralCode: f.get("referralCode")')) throw new Error("Supporter referral invitation UI is incomplete.");
if (!admin.includes("/api/admin/referrals") || !admin.includes('id="referrals"')) throw new Error("Admin referral reporting is missing.");

const expectedPlanTiers = [
  '["Basic",100,499]',
  '["Bronze",500,1249]',
  '["Silver",1250,2999]',
  '["Gold",3000,6999]',
  '["Platinum",7000,14999]',
  '["Diamond",15000,29999]',
  '["Founding",30000,'
];
for (const tier of expectedPlanTiers) {
  if (!dashboard.includes(tier)) throw new Error("Supporter dashboard is missing the canonical plan tier: " + tier);
  if (!server.includes(tier)) throw new Error("Backend is missing the canonical plan tier: " + tier);
}
if (dashboard.includes('["Silver",250,250]') || dashboard.includes('["Gold",500,500]') || dashboard.includes('["Platinum",1000,1000]') || dashboard.includes('["Diamond",5000,5000]')) throw new Error("A legacy supporter plan amount remains in the dashboard.");
if (!dashboard.includes('id="logoutHeader"') || !dashboard.includes('async function signOut()') || !dashboard.includes('id="paymentProof"') || !dashboard.includes('proofData,proofMime:') || !dashboard.includes('proofFilename:')) throw new Error("Visible dashboard sign-out and proof-of-payment upload are missing.");
if (!server.includes("proof_data") || !server.includes("payment proof columns")) throw new Error("Payment proof storage and schema checks are missing.");
if (!admin.includes("c.proof_data") || !admin.includes("Proof of payment")) throw new Error("Admin payment proof review link is missing.");
if (!server.includes("const selectedLevel=levels.find(([name])=>name===plan);")) throw new Error("Plan preference validation must use the canonical backend tier table.");
if (!dashboard.includes('id="continueToPaymentOptions"') || !dashboard.includes('id="payment-confirmation"') || !dashboard.includes("function renderPlanSelects")) throw new Error("The guided supporter contribution flow is incomplete.");


const dashboardIds = [...dashboard.matchAll(new RegExp('id="([^"]+)"', "g"))].map(match => match[1]);
const duplicateDashboardIds = dashboardIds.filter((id, index) => dashboardIds.indexOf(id) !== index);
if (duplicateDashboardIds.length) throw new Error("Supporter dashboard contains duplicate element IDs: " + [...new Set(duplicateDashboardIds)].join(", "));
for (const id of ["dashboardScreen", "support", "payment-confirmation", "plans", "referrals", "planChoices", "planAmount", "continueToPaymentOptions", "selectedPlanSummary", "selectedAmountSummary", "confirmPlanSummary", "confirmAmountSummary", "referralCount", "referralPoints", "referralLink", "copyReferralLink", "shareReferralWhatsApp"]) {
  if (!dashboard.includes('id="' + id + '"')) throw new Error("Mobile banking supporter portal is missing " + id + ".");
}
if (!dashboard.includes('onclick="openPaymentOptions()"') || !dashboard.includes('onclick="go(\'payment-confirmation\')"') || !dashboard.includes("async function openPaymentOptions()") || !dashboard.includes("function syncPaymentSummary()")) throw new Error("Supporter payment flow must connect plan selection, payment options and payment confirmation.");
if (!dashboard.includes("async function refreshVerifiedContributionSummary()") || !dashboard.includes("setInterval(refreshVerifiedContributionSummary,10000)") || !dashboard.includes('id="contributionUpdateNotice"')) throw new Error("Supporter verified contribution totals must refresh automatically and announce updates.");
if (!dashboard.includes("Request Official Payment Instructions") || !dashboard.includes("Do not transfer money to an account supplied by an unofficial source.")) throw new Error("Payment instructions must be requested from official support; do not display unverified account details.");
if (!dashboard.includes('id="referralPoints"') || !dashboard.includes('d.referral?.points') || !dashboard.includes('d.referral?.code')) throw new Error("The mobile dashboard must retain each supporter's existing referral link and points.");

if (!admin.includes("Accept request") || !admin.includes("Reject request") || !admin.includes("CREDIT ") || !admin.includes("async function approvePayment(id,button)") || !admin.includes("async function creditPayment(id,button)") || admin.includes("Accept &amp; credit supporter") || !admin.includes("Approved · ready to credit") || !admin.includes("Prepare thank-you email") || !admin.includes("Copy appreciation message") || !admin.includes("payment-details")) throw new Error("Admin payment review must separate approval, rejection and independently controlled crediting.");
console.log("Platform contract checks passed: Worker bridge, account routes, supporter dashboard, password recovery, simplified admin payment review, supporter appreciation and Cloudflare bindings.");
