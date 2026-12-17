import('node:http').then((m) => new m.Agent());
import('node:http').then(({ Server }) => new Server());
import('node:http').then(function (m) { return m.globalAgent; });
import('_http_agent').then((m) => { new m.Agent(); m._private(); });
import('_http_agent').then((m) => setup(m));
import('_http_agent').then((m) => ({ m }));
