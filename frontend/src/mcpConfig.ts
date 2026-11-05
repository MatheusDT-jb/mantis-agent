/** The Mantis MCP server as VS Code configures it. The access token is asked for by VS Code and kept in its secret
 * storage: it is never written to mcp.json nor put in an install link. */
export const MCP_SERVER_NAME = 'mantis'
const TOKEN_INPUT = { id: 'mantis-token', type: 'promptString', password: true, description: 'Mantis access token' }

const server = (url: string) => ({ type: 'http', url, headers: { Authorization: `Bearer \${input:${TOKEN_INPUT.id}}` } })
const installPayload = (url: string) => JSON.stringify({ name: MCP_SERVER_NAME, ...server(url), inputs: [TOKEN_INPUT] })

/** The content of .vscode/mcp.json (or the user mcp.json). */
export const mcpJson = (url: string) =>
  JSON.stringify({ servers: { [MCP_SERVER_NAME]: server(url) }, inputs: [TOKEN_INPUT] }, null, 2)

/** VS Code's install link (`vscode:mcp/install?<json>`): opens VS Code on the server's install page. */
export const vscodeInstallUrl = (url: string, insiders = false) =>
  `${insiders ? 'vscode-insiders' : 'vscode'}:mcp/install?${encodeURIComponent(installPayload(url))}`

/** The same server added from a terminal. Single quotes: bash, zsh and PowerShell 7 (not cmd). */
export const vscodeAddCommand = (url: string) => `code --add-mcp '${installPayload(url)}'`

/** Where MCP lives: the server says (a fixed port in Dev); this origin + /mcp also works (proxied). `null` when off. */
export const mcpUrl = (status?: { mcp?: { url: string } | null }) =>
  status?.mcp === null ? null : (status?.mcp?.url ?? `${window.location.origin}/mcp`)
