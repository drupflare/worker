<?php

if (!function_exists('cfw_bcrypt_verify')) {
	$__cfw_bcrypt = function_exists('vrzno_env') ? vrzno_env('cfwBcrypt') : null;
	if ($__cfw_bcrypt !== null) {
		$GLOBALS['__cfw_bcrypt'] = $__cfw_bcrypt;

		/**
		 * @return array<string, mixed>|null
		 *   The host's reply, or NULL when it refused.
		 */
		function cfw_bcrypt_call(array $request): ?array
		{
			$fn = $GLOBALS['__cfw_bcrypt'];
			$reply = json_decode($fn(json_encode($request)), true);
			return is_array($reply) && ($reply['ok'] ?? false) === true ? $reply : null;
		}

		/**
		 * @param string $password
		 *   The password, as valid UTF-8.
		 * @param int $cost
		 *   The work factor.
		 *
		 * @return string|null
		 *   A $2y$ hash, or NULL when the host refused.
		 */
		function cfw_bcrypt_hash($password, $cost): ?string
		{
			$reply = cfw_bcrypt_call([
				'op' => 'hash',
				'passB64' => base64_encode((string) $password),
				'cost' => (int) $cost,
			]);
			return is_string($reply['hash'] ?? null) ? $reply['hash'] : null;
		}

		/**
		 * @param string $password
		 *   The password, as valid UTF-8.
		 * @param string $hash
		 *   A $2y$ hash.
		 *
		 * @return bool|null
		 *   Whether they match, or NULL when the host refused.
		 */
		function cfw_bcrypt_verify($password, $hash): ?bool
		{
			$reply = cfw_bcrypt_call([
				'op' => 'verify',
				'passB64' => base64_encode((string) $password),
				'hash' => (string) $hash,
			]);
			return is_bool($reply['match'] ?? null) ? $reply['match'] : null;
		}
	}
}
