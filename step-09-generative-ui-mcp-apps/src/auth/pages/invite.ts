/**
 * /invite — Session-authenticated admin page to invite a team member.
 *
 * Not an MCP tool: `auth.api.inviteMember` requires `orgSessionMiddleware` and
 * a session cookie, so it runs here (browser) rather than from a Bearer
 * token. Requires admin membership in the active company.
 *
 * Renders the /accept-invitation?code=... link for the admin to share.
 */

import type { Env } from "../index";
import { createAuth } from "../index";

function escapeHtml(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function securityHeaders(): HeadersInit {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "frame-ancestors 'none'; default-src 'self'",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Content-Type-Options": "nosniff",
  };
}

function page(title: string, body: string, status = 200): Response {
  return new Response(
    `<!DOCTYPE html><html><head><title>${escapeHtml(title)}</title>` +
      `<meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<style>body{font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:2rem auto;max-width:520px;padding:0 1rem}` +
      `h1{font-size:1.25rem;margin-bottom:1rem}.card{border:1px solid #ddd;border-radius:8px;padding:1.5rem;margin:1rem 0}` +
      `.err{color:#c00;margin:.75rem 0;font-size:.9rem}` +
      `.ok{color:#087f08;margin:.75rem 0;font-size:.9rem}` +
      `input,select{width:100%;padding:.6rem;border:1px solid #ccc;border-radius:4px;margin:.5rem 0;box-sizing:border-box}` +
      `button{width:100%;padding:.7rem;border:none;border-radius:4px;background:#1a73e8;color:#fff;font-size:1rem;cursor:pointer;margin-top:.5rem}` +
      `button:hover{background:#1557b0}` +
      `a{color:#1a73e8;word-break:break-all}` +
      `.hint{font-size:.85rem;color:#666}</style></head><body>` +
      `<h1>Stockroom — ${escapeHtml(title)}</h1>${body}</body></html>`,
    { status, headers: securityHeaders() }
  );
}

export async function invitePage(request: Request, env: Env): Promise<Response> {
  const auth = createAuth(env)!;
  const authCtx = await auth.$context;

  // Require session
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    return Response.redirect(
      new URL(`/login?redirect=${encodeURIComponent("/invite")}`, request.url).toString(),
      302
    );
  }

  const activeOrgId = (session.session as any).activeOrganizationId;
  if (!activeOrgId) {
    return page("No company", `<p>You have no active company. Select one first.</p>`);
  }

  // Verify admin membership
  const member: any = await (authCtx.adapter as any).findOne({
    model: "member",
    where: [
      { field: "organizationId", value: activeOrgId },
      { field: "userId", value: session.user.id },
    ],
  });
  if (!member || member.role !== "admin") {
    return page("Admin access required", `<div class="err">Only admins can invite team members.</div>`, 403);
  }

  const org: any = await (authCtx.adapter as any).findOne({
    model: "organization",
    where: [{ field: "id", value: activeOrgId }],
  });

  if (request.method === "GET") {
    return page("Invite team member", `
      <div class="card">
        <h2>Invite to ${escapeHtml(org?.name ?? "your company")}</h2>
        <p class="hint">The invitee signs in (or signs up) and accepts at the link below.</p>
        <form method="POST">
          <label>Email address</label>
          <input type="email" name="email" placeholder="colleague@company.com" required />
          <label>Role</label>
          <select name="role">
            <option value="member">Member</option>
            <option value="admin">Admin</option>
          </select>
          <button type="submit">Send invitation</button>
        </form>
      </div>
    `);
  }

  // POST: create invitation
  const formData = await request.formData();
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const rawRole = String(formData.get("role") ?? "member");
  const role: "member" | "admin" = rawRole === "admin" ? "admin" : "member";

  if (!email || !email.includes("@")) {
    return page("Invite team member", `
      <div class="card">
        <div class="err">Please enter a valid email address.</div>
        <form method="POST">
          <label>Email address</label>
          <input type="email" name="email" value="${escapeHtml(email)}" required />
          <label>Role</label>
          <select name="role">
            <option value="member" ${role === "member" ? "selected" : ""}>Member</option>
            <option value="admin" ${role === "admin" ? "selected" : ""}>Admin</option>
          </select>
          <button type="submit">Send invitation</button>
        </form>
      </div>
    `);
  }

  try {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000); // 7 days
    const invitation: any = await (authCtx.adapter as any).create({
      model: "invitation",
      data: {
        id: crypto.randomUUID(),
        organizationId: activeOrgId,
        email,
        role,
        status: "pending",
        expiresAt,
        createdAt: now,
        inviterId: session.user.id,
      },
      forceAllowId: true,
    });

    const inviteLink = `${env.BETTER_AUTH_URL}/accept-invitation?code=${escapeHtml(invitation.id)}`;
    return page("Invitation sent", `
      <div class="card">
        <div class="ok">Invitation sent to ${escapeHtml(email)} as ${escapeHtml(role)}.</div>
        <p>Share this link with the invitee:</p>
        <p><a href="${inviteLink}">${inviteLink}</a></p>
        <p class="hint">The link expires after the invitation's TTL.</p>
        <p><a href="/invite">Invite another</a></p>
      </div>
    `);
  } catch (error) {
    return page("Invite team member", `
      <div class="card">
        <div class="err">Failed to send invitation: ${error instanceof Error ? error.message : String(error)}</div>
        <form method="POST">
          <label>Email address</label>
          <input type="email" name="email" value="${escapeHtml(email)}" required />
          <label>Role</label>
          <select name="role">
            <option value="member" ${role === "member" ? "selected" : ""}>Member</option>
            <option value="admin" ${role === "admin" ? "selected" : ""}>Admin</option>
          </select>
          <button type="submit">Try again</button>
        </form>
      </div>
    `);
  }
}
