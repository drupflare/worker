import type { CoreSocket } from 'edgeport/core';
import type { RedisConnectOptions, RedisSession } from 'edgeport/redis';
import type { SmtpConnectOptions, SmtpSession } from 'edgeport/smtp';
import type { SyslogConnectOptions, SyslogSession } from 'edgeport/syslog';

/** the session-over-an-open-socket seams edgeport 1.1.0 exports at runtime and leaves out of its types */
declare module 'edgeport/smtp' {
	export function _sessionFromSocket(
		socket: CoreSocket,
		opts: SmtpConnectOptions
	): Promise<SmtpSession>;
}

declare module 'edgeport/redis' {
	export function _connectOverSocket(
		socket: CoreSocket,
		opts: RedisConnectOptions
	): Promise<RedisSession>;
}

declare module 'edgeport/syslog' {
	export function _sessionFromSocket(
		socket: CoreSocket,
		opts: Omit<SyslogConnectOptions, 'tls'> & { tls?: SyslogConnectOptions['tls'] }
	): SyslogSession;
}
