<?php

// PHPMailer calls this for mailer 'mail'; the namespace makes its unqualified mail() resolve here
namespace PHPMailer\PHPMailer {
	function mail($to, $subject, $body, $headers = '', $params = null)
	{
		return \cfw_joomla_mail((string) $to, (string) $subject, (string) $body, (string) $headers);
	}
}

namespace {
	// mail::send() checks the global name first; PHPMailer still calls the namespaced stand-in
	if (!function_exists('mail')) {
		function mail($to, $subject, $message, $headers = '', $params = null)
		{
			return cfw_joomla_mail(
				(string) $to,
				(string) $subject,
				(string) $message,
				(string) $headers,
			);
		}
	}

	/**
	 * Hands one message to the host's mail queue, the queue Drupal and WordPress send through.
	 *
	 * Text and HTML go through; a message with an attachment is refused by name, because the host
	 * takes no attachments and a message sent without one would read as success for another message.
	 */
	function cfw_joomla_mail(string $to, string $subject, string $body, string $headers): bool
	{
		$top = cfw_mail_headers($headers);
		$type = cfw_mail_type($top);
		$text = null;
		$html = null;
		if (str_starts_with($type, 'multipart/')) {
			if ($type !== 'multipart/alternative') {
				return cfw_mail_refuse(
					'a multipart message other than multipart/alternative is not sent',
				);
			}
			$boundary = cfw_mail_param((string) ($top['content-type'] ?? ''), 'boundary');
			foreach (cfw_mail_parts($body, $boundary) as [$head, $partBody]) {
				if (cfw_mail_attached($head)) {
					return cfw_mail_refuse('an attachment is not sent');
				}
				$partType = cfw_mail_type($head);
				$decoded = cfw_mail_decode($head, $partBody);
				if ($decoded === false) {
					return cfw_mail_refuse('a message part does not decode');
				}
				if ($partType === 'text/plain' && $text === null) {
					$text = $decoded;
				} elseif ($partType === 'text/html' && $html === null) {
					$html = $decoded;
				}
			}
		} else {
			if (cfw_mail_attached($top)) {
				return cfw_mail_refuse('an attachment is not sent');
			}
			$decoded = cfw_mail_decode($top, $body);
			if ($decoded === false) {
				return cfw_mail_refuse('the message body does not decode');
			}
			if ($type === 'text/html') {
				$html = $decoded;
			} else {
				$text = $decoded;
			}
		}
		if ($text === null && $html === null) {
			return cfw_mail_refuse('the message has no text or html part');
		}

		$reply = cfw_mail_host('cfwMail', [
			'to' => $to,
			'from' => (string) ($top['from'] ?? ''),
			'replyTo' => (string) ($top['reply-to'] ?? ''),
			'subject' => function_exists('mb_decode_mimeheader')
				? mb_decode_mimeheader($subject)
				: $subject,
			'text' => $text ?? '',
			'html' => $html,
			'headers' => (object) array_filter(
				['Cc' => $top['cc'] ?? null, 'Bcc' => $top['bcc'] ?? null],
				static fn($v) => $v !== null && $v !== '',
			),
		]);
		if (($reply['ok'] ?? false) !== true) {
			return cfw_mail_refuse(
				'the host did not accept the message: ' . ($reply['error'] ?? 'unknown'),
			);
		}
		return true;
	}

	/** records why a message was not sent, through the host log, and answers false for PHPMailer */
	function cfw_mail_refuse(string $why): bool
	{
		cfw_mail_host('cfwLog', ['level' => 'warn', 'channel' => 'mail', 'message' => $why]);
		return false;
	}

	/**
	 * Calls a host capability the way Host::call does, without the drupflare module.
	 *
	 * @return array the decoded reply, or a failed one that names the problem
	 */
	function cfw_mail_host(string $name, array $payload): array
	{
		$candidate = function_exists('vrzno_env') ? vrzno_env($name) : null;
		if (!is_object($candidate) && !is_callable($candidate)) {
			return [
				'ok' => false,
				'error' => "capability $name is not installed in this deployment",
			];
		}
		$json = json_encode($payload);
		if (!is_string($json)) {
			return ['ok' => false, 'error' => 'the request could not be encoded'];
		}
		$reply = json_decode((string) $candidate($json), true);
		return is_array($reply) ? $reply : ['ok' => false, 'error' => 'the host returned no reply'];
	}

	/** the header block as lowercase names, with folded lines joined */
	function cfw_mail_headers(string $raw): array
	{
		$out = [];
		$last = null;
		foreach (preg_split('/\r\n|\n/', $raw) as $line) {
			if ($line === '') {
				continue;
			}
			if (($line[0] === ' ' || $line[0] === "\t") && $last !== null) {
				$out[$last] .= ' ' . trim($line);
				continue;
			}
			$colon = strpos($line, ':');
			if ($colon === false) {
				continue;
			}
			$last = strtolower(trim(substr($line, 0, $colon)));
			$out[$last] = trim(substr($line, $colon + 1));
		}
		return $out;
	}

	function cfw_mail_type(array $head): string
	{
		return strtolower(trim(explode(';', (string) ($head['content-type'] ?? 'text/plain'))[0]));
	}

	function cfw_mail_param(string $value, string $name): string
	{
		return preg_match('/;\s*' . $name . '="?([^";]+)"?/i', $value, $m) === 1 ? $m[1] : '';
	}

	function cfw_mail_attached(array $head): bool
	{
		return stripos((string) ($head['content-disposition'] ?? ''), 'attachment') !== false;
	}

	/**
	 * The parts of a multipart body as [headers, body] pairs, the preamble and epilogue left out.
	 *
	 * @return array<int, array{0: array, 1: string}>
	 */
	function cfw_mail_parts(string $body, string $boundary): array
	{
		if ($boundary === '') {
			return [];
		}
		$parts = [];
		$chunks = explode("--$boundary", $body);
		array_shift($chunks);
		foreach ($chunks as $chunk) {
			if (str_starts_with($chunk, '--')) {
				break;
			}
			$chunk = preg_replace('/^\r?\n/', '', $chunk);
			$split = preg_split('/\r?\n\r?\n/', $chunk, 2);
			$partBody = preg_replace('/\r?\n$/', '', $split[1] ?? '');
			$parts[] = [cfw_mail_headers($split[0]), $partBody];
		}
		return $parts;
	}

	/** the body as its transfer encoding says, or false when it does not decode */
	function cfw_mail_decode(array $head, string $body): string|false
	{
		return match (strtolower((string) ($head['content-transfer-encoding'] ?? '7bit'))) {
			'base64' => base64_decode(preg_replace('/\s+/', '', $body), true),
			'quoted-printable' => quoted_printable_decode($body),
			default => $body,
		};
	}
}
