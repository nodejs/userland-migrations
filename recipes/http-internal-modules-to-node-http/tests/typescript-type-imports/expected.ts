import type { IncomingMessage } from 'node:http';
import type { ServerResponse as Res } from 'node:http';
import type { _private } from '_http_agent';
import { Server } from 'node:http';

function handle(req: IncomingMessage, res: Res): Server {
	return new Server();
}
