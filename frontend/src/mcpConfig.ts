/** The Mantis MCP server as VS Code configures it (planning/12 §6.1). By default the entry is just the URL: VS Code
 * gets a 401 on first use, finds the sign-in (OAuth) and opens the browser. The token variant is the fallback for
 * clients without OAuth: VS Code asks for the token and keeps it in its secret storage, never in mcp.json or a link. */
export const MCP_SERVER_NAME = 'mantis'
const TOKEN_INPUT = { id: 'mantis-token', type: 'promptString', password: true, description: 'Mantis access token' }

const server = (url: string, token: boolean) => token
  ? { type: 'http', url, headers: { Authorization: `Bearer \${input:${TOKEN_INPUT.id}}` } }
  : { type: 'http', url }
const inputs = (token: boolean) => (token ? { inputs: [TOKEN_INPUT] } : {})
const installPayload = (url: string, token: boolean) => JSON.stringify({ name: MCP_SERVER_NAME, ...server(url, token), ...inputs(token) })

/** The content of .vscode/mcp.json (or the user mcp.json). */
export const mcpJson = (url: string, token = false) =>
  JSON.stringify({ servers: { [MCP_SERVER_NAME]: server(url, token) }, ...inputs(token) }, null, 2)

/** VS Code's install link (`vscode:mcp/install?<json>`): opens VS Code on the server's install page. */
export const vscodeInstallUrl = (url: string, insiders = false, token = false) =>
  `${insiders ? 'vscode-insiders' : 'vscode'}:mcp/install?${encodeURIComponent(installPayload(url, token))}`

/** The same server added from a terminal. Single quotes: bash, zsh and PowerShell 7 (not cmd). */
export const vscodeAddCommand = (url: string, token = false) => `code --add-mcp '${installPayload(url, token)}'`

/** Where MCP lives: the server says (a fixed port in Dev); this origin + /mcp also works (proxied). `null` when off. */
export const mcpUrl = (status?: { mcp?: { url: string } | null }) =>
  status?.mcp === null ? null : (status?.mcp?.url ?? `${window.location.origin}/mcp`)
