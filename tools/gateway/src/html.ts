export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** `body` is HTML: escape anything in it that did not come from this code. */
export function page(title: string, body: string, status = 200, headers = new Headers()): Response {
  headers.set('content-type', 'text/html; charset=utf-8');
  headers.set('cache-control', 'no-store');
  headers.set('x-content-type-options', 'nosniff');
  headers.set('x-frame-options', 'DENY');
  headers.set('referrer-policy', 'same-origin');
  headers.set(
    'content-security-policy',
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  );
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
<style>:root{color-scheme:light}
body{font-family:system-ui,sans-serif;max-width:520px;margin:10vh auto;padding:0 20px;line-height:1.5;color:#222;background:#fff}
button,.button,input{font:inherit;padding:10px 16px;border-radius:8px;border:1px solid #bbb;background:#fff;color:#222}
button,.button{cursor:pointer;text-decoration:none;display:inline-block}
button.primary,.button.primary{background:#0b57d0;border-color:#0b57d0;color:#fff}
ul{list-style:none;padding:0}
li{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 0;border-bottom:1px solid #ddd}
li span{min-width:0;overflow-wrap:anywhere}
small{color:#555;display:block}
.note{background:#eef3fc;padding:10px 14px;border-radius:8px}
.add{display:flex;gap:8px;flex-wrap:wrap;align-items:end}
.add label{flex:1 1 200px}
.add input{width:100%;box-sizing:border-box}</style></head>
<body><h1>${escapeHtml(title)}</h1>${body}</body></html>`,
    { status, headers },
  );
}

export const message = (title: string, text: string, status: number, headers?: Headers) =>
  page(title, `<p>${escapeHtml(text)}</p>`, status, headers);

export function redirect(location: string, headers = new Headers(), status = 302): Response {
  headers.set('location', location);
  return new Response(null, { status, headers });
}
