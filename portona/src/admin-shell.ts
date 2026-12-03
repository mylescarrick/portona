// The admin page: a fixed HTML shell that loads the Effect UI app (ui/,
// built into public/admin-ui) and lets it call /admin/api. src/admin.ts sends
// it only after the Access check passes. It holds no data: the app fetches
// everything through the API, which checks every request again.
//
// The policy allows only this origin's scripts and API, so an injected
// script or a page that frames this one gets nothing.
const POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ")

const HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Portona</title>
    <link rel="stylesheet" href="/admin-ui/app.css" />
    <script type="module" src="/admin-ui/app.js"></script>
  </head>
  <body>
    <div id="app"></div>
  </body>
</html>
`

export const adminShell = () =>
  new Response(HTML, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": POLICY,
      "cache-control": "no-store",
      "referrer-policy": "same-origin",
      "x-content-type-options": "nosniff",
    },
  })
