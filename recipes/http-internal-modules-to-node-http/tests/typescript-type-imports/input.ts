import type { IncomingMessage } from '_http_incoming';
import type { ServerResponse as Res } from 'node:_http_server';
import type { _private } from '_http_agent';
import { Server } from '_http_server';

function handle(req: IncomingMessage, res: Res): Server {
	return new Server();
}
