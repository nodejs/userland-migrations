import('_http_agent').then((m) => new m.Agent());
import('_http_server').then(({ Server }) => new Server());
import('_http_agent').then(function (m) { return m.globalAgent; });
import('_http_agent').then((m) => { new m.Agent(); m._private(); });
import('_http_agent').then((m) => setup(m));
import('_http_agent').then((m) => ({ m }));
