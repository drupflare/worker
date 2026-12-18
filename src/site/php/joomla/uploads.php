<?php

// Joomla's media roots live on the request's disk, which is gone at the end of the request; these
// copy the named part of them to the file store on the way in and the changed part back out
final class CfwJoomlaFiles
{
	public const ROOTS = ['images', 'files'];
	// the cap the multipart parser already applies to an upload
	public const FILE_BYTES = 10485760;
	public const RESTORE_FILES = 200;
	public const RESTORE_BYTES = 16777216;
	public const WRITES = 50;

	/** @var array<string, string> rel path => md5 of the bytes restored or stored last */
	public static array $known = [];
	/** @var string[] */
	public static array $refused = [];
	public static int $restoredBytes = 0;
	// where the tree sits on the request's disk; a test points it at a scratch directory
	public static string $root = '/joomla';

	/**
	 * Restores the file or the immediate entries of the folder a request names in its `path` field.
	 *
	 * Joomla's media manager names its target as `local-images:/folder` or `local-files:/file`.
	 */
	public static function restore(array $request): void
	{
		$named = self::named($request);
		if ($named === null || !self::ready()) {
			return;
		}
		[$root, $rel] = $named;
		$stat = self::call('cfwFileStat', ['uri' => self::uri($root, $rel)]);
		if (($stat['ok'] ?? false) === true) {
			self::fetch($root, $rel, (int) ($stat['size'] ?? 0));
			return;
		}
		self::mkdir($root, $rel);
		$list = self::call('cfwFileList', [
			'prefix' => self::uri($root, $rel) . '/',
			'limit' => self::RESTORE_FILES + 1,
		]);
		if (($list['ok'] ?? false) !== true) {
			self::refuse(
				self::uri($root, $rel) . ' could not be listed: ' . ($list['error'] ?? 'unknown'),
			);
			return;
		}
		$files = is_array($list['files'] ?? null) ? $list['files'] : [];
		if (count($files) > self::RESTORE_FILES) {
			self::refuse(
				rtrim("$root/$rel", '/') .
					' holds more than ' .
					self::RESTORE_FILES .
					' entries; the folder is not restored',
			);
			return;
		}
		$prefix = self::uri($root, $rel) . '/';
		foreach ($files as $file) {
			$tail = substr((string) ($file['uri'] ?? ''), strlen($prefix));
			if ($tail === '') {
				continue;
			}
			if (str_contains($tail, '/')) {
				self::mkdir($root, ($rel === '' ? '' : "$rel/") . strstr($tail, '/', true));
				continue;
			}
			self::fetch($root, ($rel === '' ? '' : "$rel/") . $tail, (int) ($file['size'] ?? 0));
		}
	}

	/**
	 * Copies every changed file under the roots to the store and removes the ones Joomla deleted.
	 *
	 * Only files this request restored or wrote are known, so a folder the request did not name is
	 * neither walked into the store nor deleted from it. A refusal turns the reply into a named 500.
	 */
	public static function sync(array &$out): void
	{
		if (!self::ready()) {
			return;
		}
		$seen = [];
		$writes = 0;
		foreach (self::ROOTS as $root) {
			if (!is_dir(self::$root . "/$root")) {
				continue;
			}
			$walk = new RecursiveIteratorIterator(
				new RecursiveDirectoryIterator(
					self::$root . "/$root",
					FilesystemIterator::SKIP_DOTS,
				),
			);
			foreach ($walk as $file) {
				if (!$file->isFile()) {
					continue;
				}
				$rel = substr($file->getPathname(), strlen(self::$root) + 1);
				$seen[$rel] = true;
				$bytes = (string) file_get_contents($file->getPathname());
				$hash = md5($bytes);
				if ((self::$known[$rel] ?? null) === $hash) {
					continue;
				}
				if (strlen($bytes) > self::FILE_BYTES) {
					self::refuse(
						"$rel is " . strlen($bytes) . ' bytes; the file cap is ' . self::FILE_BYTES,
					);
					continue;
				}
				if (++$writes > self::WRITES) {
					self::refuse(
						'more than ' .
							self::WRITES .
							' files changed in one request; ' .
							"$rel was not stored",
					);
					break 2;
				}
				$reply = self::call('cfwFileWrite', [
					'uri' => "public://$rel",
					'b64' => base64_encode($bytes),
					'mime' => self::mime($rel),
				]);
				if (($reply['ok'] ?? false) === true) {
					self::$known[$rel] = $hash;
				} else {
					self::refuse("$rel was not stored: " . ($reply['error'] ?? 'unknown'));
				}
			}
		}
		foreach (array_keys(self::$known) as $rel) {
			if (isset($seen[$rel])) {
				continue;
			}
			if (++$writes > self::WRITES) {
				self::refuse(
					'more than ' .
						self::WRITES .
						" files changed in one request; $rel was not deleted",
				);
				break;
			}
			self::call('cfwFileDelete', ['uri' => "public://$rel"]);
			unset(self::$known[$rel]);
		}
		if (self::$refused !== []) {
			$out['status'] = 500;
			$out['contentType'] = 'text/plain; charset=UTF-8';
			$out['html'] =
				"the file store refused part of this request:\n" .
				implode("\n", self::$refused) .
				"\n";
			$out['bytes'] = strlen($out['html']);
		}
	}

	/** the refusal to answer an upload with, or null when it can persist */
	public static function refusalForUploads(array $uploads): ?string
	{
		if ($uploads === [] || self::ready()) {
			return null;
		}
		return 'the file store is not installed in this deployment, so an upload would not persist';
	}

	/** the one file a restore reads, refused by name when it is over a cap or offloaded */
	private static function fetch(string $root, string $rel, int $size): void
	{
		if (count(self::$known) >= self::RESTORE_FILES) {
			self::refuse(
				"$root/$rel was not restored: more than " . self::RESTORE_FILES . ' files',
			);
			return;
		}
		if (self::$restoredBytes + $size > self::RESTORE_BYTES) {
			self::refuse(
				"$root/$rel was not restored: the request's restore cap is " .
					self::RESTORE_BYTES .
					' bytes',
			);
			return;
		}
		$reply = self::call('cfwFileRead', ['uri' => self::uri($root, $rel)]);
		if (($reply['offloaded'] ?? false) === true) {
			self::refuse(
				"$root/$rel is offloaded to R2; a restore is queued, so retry the request",
			);
			return;
		}
		$bytes =
			($reply['ok'] ?? false) === true && is_string($reply['b64'] ?? null)
				? base64_decode($reply['b64'], true)
				: false;
		if ($bytes === false) {
			self::refuse(
				"$root/$rel could not be read from the file store: " .
					($reply['error'] ?? 'unknown'),
			);
			return;
		}
		self::mkdir($root, dirname($rel) === '.' ? '' : dirname($rel));
		if (file_put_contents(self::$root . "/$root/$rel", $bytes) === false) {
			self::refuse("$root/$rel could not be written to the request's disk");
			return;
		}
		self::$restoredBytes += strlen($bytes);
		self::$known["$root/$rel"] = md5($bytes);
	}

	/** the root and path a request names, or null when it names no persisted path */
	private static function named(array $request): ?array
	{
		$path = $request['path'] ?? null;
		if (!is_string($path) || preg_match('#^local-(images|files):/(.*)$#', $path, $m) !== 1) {
			return null;
		}
		$rel = trim($m[2], '/');
		if (str_contains($rel, "\0")) {
			return null;
		}
		if ($rel !== '') {
			foreach (explode('/', $rel) as $segment) {
				if ($segment === '' || $segment === '.' || $segment === '..') {
					return null;
				}
			}
		}
		return [$m[1], $rel];
	}

	/** the stored content type, from the extension; the front worker serves other types as downloads */
	private static function mime(string $rel): ?string
	{
		return match (strtolower((string) pathinfo($rel, PATHINFO_EXTENSION))) {
			'png' => 'image/png',
			'jpg', 'jpeg' => 'image/jpeg',
			'gif' => 'image/gif',
			'webp' => 'image/webp',
			'avif' => 'image/avif',
			'svg' => 'image/svg+xml',
			'pdf' => 'application/pdf',
			'txt' => 'text/plain',
			default => null,
		};
	}

	private static function uri(string $root, string $rel): string
	{
		return $rel === '' ? "public://$root" : "public://$root/$rel";
	}

	private static function mkdir(string $root, string $rel): void
	{
		$dir = self::$root . "/$root" . ($rel === '' ? '' : "/$rel");
		if (!is_dir($dir)) {
			@mkdir($dir, 0777, true);
		}
	}

	private static function refuse(string $why): void
	{
		self::$refused[] = $why;
	}

	private static function ready(): bool
	{
		foreach (['cfwFileRead', 'cfwFileWrite'] as $name) {
			$candidate = function_exists('vrzno_env') ? vrzno_env($name) : null;
			if (!is_object($candidate) && !is_callable($candidate)) {
				return false;
			}
		}
		return true;
	}

	/** one host capability call, answered as an array; a failed call names what went wrong */
	private static function call(string $name, array $payload): array
	{
		$candidate = function_exists('vrzno_env') ? vrzno_env($name) : null;
		$json = json_encode($payload);
		if (!is_string($json)) {
			return ['ok' => false, 'error' => 'the request could not be encoded'];
		}
		$reply = json_decode((string) $candidate($json), true);
		return is_array($reply) ? $reply : ['ok' => false, 'error' => 'the host returned no reply'];
	}
}
