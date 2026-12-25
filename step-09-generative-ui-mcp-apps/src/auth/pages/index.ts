/**
 * Auth pages: login, consent, select-company, invite, accept-invitation.
 *
 * All pages render HTML (no framework), escape every dynamic value, and send
 * X-Frame-Options: DENY + CSP frame-ancestors 'none'. No page accepts a company
 * or user id from input — identity always comes from the verified session.
 */

import type { Env } from "../index";
import { loginPage } from "./login";
import { consentPage } from "./consent";
import { selectCompanyPage } from "./select-company";
import { invitePage } from "./invite";
import { acceptInvitationPage } from "./accept-invitation";
import { widgetPreviewPage } from "../../widgets/preview";

export async function handlePages(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const pathname = url.pathname;

  if (pathname === "/login") return loginPage(request, env);
  if (pathname === "/consent") return consentPage(request, env);
  if (pathname === "/select-company") return selectCompanyPage(request, env);
  if (pathname === "/invite") return invitePage(request, env);
  if (pathname === "/accept-invitation") return acceptInvitationPage(request, env);
  if (pathname.startsWith("/widget-preview/")) return widgetPreviewPage(request, env);

  // Root: short info page
  if (pathname === "/") {
    return new Response(
      `<!DOCTYPE html><html><body><h1>Stockroom MCP Auth</h1>` +
        `<p>OAuth-protected MCP server at <code>/mcp</code>.</p>` +
        `<p><a href="/login">Sign in</a></p></body></html>`,
      { headers: { "Content-Type": "text/html; charset=utf-8" } }
    );
  }

  return new Response("Not found", { status: 404 });
}
