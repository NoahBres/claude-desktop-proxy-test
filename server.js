const http = require('http');

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', chunk => body += chunk);
  req.on('end', () => {
    console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
    console.log('  Headers:', JSON.stringify(req.headers, null, 2).split('\n').slice(0,8).join('\n'));
    if (body) console.log('  Body:', body.substring(0, 200));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'received', url: req.url }));
  });
});

server.listen(3001, () => console.log('Logging proxy on http://localhost:3001'));
