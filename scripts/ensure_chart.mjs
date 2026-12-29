// Ensure TradingView has a /chart/ tab open (the MCP screener needs one).
const PORT = process.argv[2] || '9223';
(await import('../src/connection.js')).assertCdpAllowed(PORT, '127.0.0.1');
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
if (list.some(t => (t.url || '').includes('/chart'))) process.exit(0);
const page = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
if (!page) process.exit(0);
const { default: WebSocket } = await import('/Users/ianyu/GitHub/tradingview-mcp/node_modules/ws/index.js');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.on('open', r));
ws.send(JSON.stringify({ id: 1, method: 'Page.navigate', params: { url: 'https://tw.tradingview.com/chart/' } }));
await new Promise(r => setTimeout(r, 1500));
ws.close();
