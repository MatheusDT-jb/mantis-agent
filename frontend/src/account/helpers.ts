/** URL and label helpers of the account screens (kept apart from the components for React fast refresh). */

/** `<app>/device?user_code=…`: the verification page of the device flow (planning/12 §4.2). */
export function isDevicePage(pathname = window.location.pathname): boolean {
  return pathname.replace(/\/+$/, '') === '/device'
}

/** `<app>/authorize?client_id=…`: the consent page of an MCP client's sign-in (planning/12 §4.3). */
export function isAuthorizePage(pathname = window.location.pathname): boolean {
  return pathname.replace(/\/+$/, '') === '/authorize'
}

/** Two initials for the avatar fallback: "Ana Souza" → "AS", "ana.souza@x.com" → "AS". */
export function initials(label: string): string {
  const words = label.split('@')[0].split(/[\s._-]+/).filter(Boolean)
  return ((words[0]?.[0] ?? '?') + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase()
}
