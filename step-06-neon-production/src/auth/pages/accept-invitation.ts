/**
 * /accept-invitation — Accept or decline a company invitation.
 *
 * GET shows the company and role (requires a session — redirects to /login if
 * none). POST accepts via adapter operations with the invitee's cookie,
 * or declines by deleting the pending row.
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
      `button{padding:.7rem 1.5rem;border:none;border-radius:4px;font-size:1rem;cursor:pointer;margin:.5rem .5rem .5rem 0}` +
      `button.accept{background:#1a73e8;color:#fff}button.accept:hover{background:#1557b0}` +
      `button.decline{background:#f5f5f5;color:#111;border:1px solid #ccc}` +
      `button.decline:hover{background:#e8e8e8}</style></head><body>` +
      `<h1>Stockroom — ${escapeHtml(title)}</h1>${body}</body></html>`,
    { status, headers: securityHeaders() }
  );
}

export async function acceptInvitationPage(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get("code") ?? "";

  if (!code) {
    return page("Invalid invitation", `<div class="err">Missing invitation code.</div>`, 400);
  }

  const auth = createAuth(env)!;
  const authCtx = await auth.$context;

  // Invitee must have a session (sign in or sign up first).
  let session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    return Response.redirect(
      new URL(`/login?redirect=${encodeURIComponent(`/accept-invitation?code=${code}`)}`, request.url).toString(),
      302
    );
  }

  // Look up the pending invitation.
  const invitation: any = await (authCtx.adapter as any).findOne({
    model: "invitation",
    where: [
      { field: "id", value: code },
      { field: "status", value: "pending" },
    ],
  });

  if (!invitation) {
    return page("Invalid or expired invitation", `<div class="err">This invitation is not valid or has already been used.</div>`, 404);
  }

  if (invitation.expiresAt && new Date(invitation.expiresAt) < new Date()) {
    return page("Invitation expired", `<div class="err">This invitation has expired.</div>`, 410);
  }

  // Only the invited email address may view or accept this invitation.
  if (
    !session.user.email ||
    session.user.email.toLowerCase() !== String(invitation.email ?? "").toLowerCase()
  ) {
    return page(
      "Access denied",
      `<div class="err">This invitation was sent to a different email address. Sign in with the invited account to accept it.</div>`,
      403
    );
  }

  const org: any = await (authCtx.adapter as any).findOne({
    model: "organization",
    where: [{ field: "id", value: invitation.organizationId }],
  });

  if (request.method === "GET") {
    return page("Join company", `
      <div class="card">
        <h2>Join ${escapeHtml(org?.name ?? "this company")}?</h2>
        <p>Invited as <strong>${escapeHtml(invitation.role)}</strong> to ${escapeHtml(
          org?.name ?? "this company"
        )}.</p>
        <p>Signed in as ${escapeHtml(session.user.email)}.</p>
        <form method="POST">
          <input type="hidden" name="code" value="${escapeHtml(code)}" />
          <button type="submit" name="accept" value="true" class="accept">Accept invitation</button>
          <button type="submit" name="accept" value="false" class="decline">Decline</button>
        </form>
      </div>
    `);
  }

  // POST: accept or decline.
  const formData = await request.formData();
  const accept = formData.get("accept") === "true";
  const bodyCode = String(formData.get("code") ?? "");

  if (bodyCode !== code) {
    return page("Invalid request", `<div class="err">Request verification failed.</div>`, 400);
  }

  if (accept) {
    const safeRole: "member" | "admin" = invitation.role === "admin" ? "admin" : "member";
    // Accept: add user as member, set active org, mark invitation accepted.
    await (authCtx.adapter as any).create({
      model: "member",
      data: {
        organizationId: invitation.organizationId,
        userId: session.user.id,
        role: safeRole,
        createdAt: new Date(),
      },
    });
    await (authCtx.adapter as any).update({
      model: "session",
      where: [{ field: "id", value: session.session.id }],
      update: { activeOrganizationId: invitation.organizationId },
    });
    await (authCtx.adapter as any).update({
      model: "invitation",
      where: [{ field: "id", value: code }],
      update: { status: "accepted" },
    });
    return page("Welcome!", `
      <div class="card">
        <div class="ok">You've joined ${escapeHtml(org?.name ?? "this company")}.</div>
        <p><a href="/mcp">Open the MCP connector</a></p>
      </div>
    `);
  }

  // Decline: delete the pending invitation.
  await (authCtx.adapter as any).delete({
    model: "invitation",
    where: [{ field: "id", value: code }],
  });
  return page("Invitation declined", `<p>You declined the invitation.</p>`);
}
